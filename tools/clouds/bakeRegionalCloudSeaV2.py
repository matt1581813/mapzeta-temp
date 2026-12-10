"""V2.5 periodic volumetric cumulus modeling and 512 m erosion texture."""

import math

import numpy as np
from PIL import Image, ImageDraw
from scipy import fft
from scipy.interpolate import PchipInterpolator
from scipy.ndimage import distance_transform_edt, label, map_coordinates
from scipy.spatial import cKDTree


SIZE, DEPTH, DETAIL_SIZE = 512, 64, 128
TILE, BASE, TOP = 24576.0, 650.0, 2250.0
THICKNESS = TOP - BASE
DX, DZ = TILE / SIZE, THICKNESS / DEPTH
SPACING = (DZ, DX, DX)
MARGIN = 1.55 * math.hypot(*SPACING)
ALTITUDES = BASE + (np.arange(DEPTH, dtype=np.float32) + .5) * DZ


def smoothstep(value):
    t = np.clip(value, 0, 1)
    return t * t * (3 - 2 * t)


def spectral_noise(size, bands, rng, angle=0):
    white = rng.standard_normal((size,) * len(bands), dtype=np.float32)
    frequencies = fft.fftfreq(size) * size
    kz, ky, kx = None, frequencies[:, None], frequencies[None, :]
    if len(bands) == 3:
        kz, ky = frequencies[:, None, None], frequencies[None, :, None]
    c, s = math.cos(angle), math.sin(angle)
    along, across = c*kx + s*ky, -s*kx + c*ky
    energy = (along / bands[-1])**2 + (across / bands[-2])**2
    if kz is not None:
        energy = energy + (kz / bands[0])**2
    # A full FFT keeps the rotated filter even under frequency inversion.
    kernel = np.exp(-.5 * energy).astype(np.float32)
    kernel.flat[0] = 0
    field = fft.ifftn(fft.fftn(white) * kernel).real
    return field / field.std()


def worley(size, cells, rank, rng):
    lattice = np.indices((cells,) * rank).reshape(rank, -1).T
    sites = lattice + rng.uniform(.10, .90, lattice.shape)
    tree = cKDTree(sites, boxsize=cells)
    axis = (np.arange(size) + .5) * (cells / size)
    grid = np.stack(np.meshgrid(*([axis] * rank), indexing="ij"), axis=-1)
    distance, _ = tree.query(grid, workers=8)
    return np.clip(1 - distance, 0, 1).astype(np.float32)


def curl_field(size, frequency, rng):
    potential = [spectral_noise(size, (frequency,) * 3, rng) for _ in range(3)]

    def derivative(channel, axis):
        field = potential[channel]
        return np.roll(field, -1, axis) - np.roll(field, 1, axis)

    curl = (
        derivative(1, 2) - derivative(2, 1),
        derivative(2, 0) - derivative(0, 2),
        derivative(0, 1) - derivative(1, 0),
    )
    scale = np.quantile(np.abs(curl), .98)
    return tuple(np.tanh(channel / scale) for channel in curl)


def periodic_edt(mask, spacing):
    """Exact EDT with periodic horizontal axes and open vertical boundaries."""
    # A finite nonperiodic EDT gives an upper bound on how much wrapped halo
    # can matter for each block. All nearer candidates are then inside the halo.
    upper = distance_transform_edt(mask, sampling=spacing)
    result = np.empty_like(upper)
    block_size = 128
    for y in range(0, SIZE, block_size):
        for x in range(0, SIZE, block_size):
            block = np.s_[..., y:y+block_size, x:x+block_size]
            halo = math.ceil(upper[block].max() / DX) + 1
            yy = np.arange(y-halo, y+block_size+halo) % SIZE
            xx = np.arange(x-halo, x+block_size+halo) % SIZE
            padded = mask[..., yy[:, None], xx]
            center = np.s_[..., halo:halo+block_size, halo:halo+block_size]
            result[block] = distance_transform_edt(padded, sampling=spacing)[center]
    return result


def remove_small_islands(projected):
    """Find 8-connected islands across the two wrap seams before measuring area."""
    components, count = label(projected, structure=np.ones((3, 3)))
    parent = np.arange(count + 1)

    def root(component):
        while parent[component] != component:
            parent[component] = parent[parent[component]]
            component = parent[component]
        return component

    for axis in (components, components.T):
        for shift in (-1, 0, 1):
            opposite = np.roll(axis[-1], shift)
            for a, b in zip(axis[0], opposite):
                if a and b:
                    parent[root(a)] = root(b)
    groups = np.array([root(i) for i in range(count + 1)])[components]
    areas = np.bincount(groups.ravel(), minlength=count + 1)
    small = (groups > 0) & (areas[groups] < 6)
    return small, int(np.count_nonzero((areas[1:] > 0) & (areas[1:] < 6)))


def weather_envelope(weather, rng):
    macro = spectral_noise(SIZE, (7.6, 3.9), rng, angle=.54)
    streets = spectral_noise(SIZE, (14.0, 5.4), rng, angle=.54)
    cellular = worley(SIZE, 12, 2, rng)
    score = (
        .40 * weather[..., 0] + .18 * weather[..., 1]
        + .29 * (.5 + .5 * np.tanh(.8 * macro + .26 * streets))
        + .13 * cellular
    )
    k = fft.fftfreq(SIZE) / DX
    k2 = k[:, None]**2 + k[None, :]**2
    weather_spectrum = fft.fft2(score)
    score = fft.ifft2(weather_spectrum * np.exp(-2*(np.pi*105)**2*k2)).real
    dry, wet = np.quantile(score, [.40, .84])
    coverage = smoothstep((score - dry) / (wet - dry)).astype(np.float32)
    height = spectral_noise(SIZE, (5.6, 5.6), rng)
    base = 775 + 65 * np.tanh(.68 * height + .21 * macro)
    # Convective height follows kilometre-scale clusters. The footprint can
    # retain smaller streets and gaps without turning them into tall needles.
    convection = fft.ifft2(weather_spectrum * np.exp(-2*(np.pi*525)**2*k2)).real
    weak, strong = np.quantile(convection, [.50, .98])
    strength = smoothstep((convection - weak) / (strong - weak))
    top = np.clip(base + 350 + 1000 * strength, 1060, 2180).astype(np.float32)
    return coverage, base, top


def sample_volume(field, cycles, metres):
    scale = field.shape[0] * cycles / TILE
    return map_coordinates(field, tuple(axis*scale - .5 for axis in metres),
                           order=1, mode="grid-wrap")


def shape_mip(shape, stride):
    size = shape.shape[0] // stride
    pooled = shape.reshape((size, stride) * 3).mean(axis=(1, 3, 5))
    return np.clip((pooled - .57) / .36, 0, 1)


def model_clouds(weather, shape, turbulence, rng):
    coverage, base, top = weather_envelope(weather, rng)
    print("Sculpting 3D regional cumulus", flush=True)
    axis = (np.arange(SIZE, dtype=np.float32) + .5) * DX
    yy, xx = np.meshgrid(axis, axis, indexing="ij")
    # Prefilter the source to match each octave's spacing on the regional
    # grid. The native shape median is close to .80 before normalization.
    cluster_shape = shape_mip(shape, 2)
    turret_shape = shape_mip(shape, 4)
    shoulders = worley(128, 8, 3, rng)
    curl = curl_field(48, 2.1, rng)
    ripple_scale = turbulence.shape[0] * 2 / TILE
    ripple = tuple(
        map_coordinates(channel, (yy*ripple_scale - .5, xx*ripple_scale - .5),
                        order=1, mode="grid-wrap")
        for channel in np.moveaxis(turbulence, -1, 0)
    )
    density = np.empty((DEPTH, SIZE, SIZE), dtype=np.float32)
    base_skirt = np.empty_like(density)
    for k, z in enumerate(ALTITUDES):
        height = np.full_like(xx, z-BASE)
        shear = smoothstep((z - 1000) / 1180)
        amplitude = 120 - 50*shear
        wz, wy, wx = (sample_volume(channel, 5, (height, yy, xx)) for channel in curl)
        x = xx + amplitude*wx + 190*shear + 32*(ripple[0] - .5)
        y = yy + amplitude*wy + 73*shear + 32*(ripple[1] - .5)
        h = height + amplitude*wz + 24*(ripple[2] - .5)
        coords = (y / DX - .5, x / DX - .5)
        cov, condensation, ceiling = (
            map_coordinates(field, coords, order=1, mode="grid-wrap")
            for field in (coverage, base, top)
        )
        lift = z - condensation
        relative = lift / (ceiling - condensation)
        vertical = smoothstep(relative / .31) * smoothstep((1-relative) / .58)
        envelope = cov * vertical
        macro = sample_volume(cluster_shape, 10, (h, y, x))
        turret = sample_volume(turret_shape, 24, (h + 389, y + 703, x + 311))
        fine = sample_volume(shoulders, 8, (h, y, x))
        billow = .24*macro + .36*turret + .40*fine
        # The erosion threshold varies in all three axes. Adjacent layers can
        # retain different lobes through the same weather column.
        density[k] = np.maximum(envelope - (.04 + .64*(1-billow)), 0)
        base_skirt[k] = smoothstep((lift - 95) / 145)

    removed, island_count = remove_small_islands((density > 0).any(axis=0))
    density[:, removed] = 0
    occupied = density > 0
    positive = density[occupied]
    anchors = np.quantile(positive, [0, .10, .50, .90, .99, 1])
    # Calibrate only the occupied field to the shader's erosion thresholds.
    # A monotone remap keeps the geometry and all 3D gradients in place.
    curve = PchipInterpolator(anchors, [1/255, .12, .42, .79, .95, 1])
    model = np.zeros((*density.shape, 4), dtype=np.uint8)
    model[..., 0][occupied] = np.rint(255 * curve(positive)).astype(np.uint8)
    profile = model[..., 0][occupied].astype(np.float32) / 255
    dense = smoothstep((profile - .15) / .51)
    detail_type = .22 + dense * (.29 + (.36 + .09*profile)*base_skirt[occupied])
    mass = np.clip(.62 + .36 * profile**.55, .56, 1)
    model[..., 1][occupied] = np.rint(255 * detail_type).astype(np.uint8)
    model[..., 2][occupied] = np.rint(255 * mass).astype(np.uint8)

    stats = dict(
        removedProjectedIslands=island_count,
        removedProjectedPixels=int(removed.sum()),
        condensationBaseMetres=[float(base.min()), float(base.max())],
        nominalTopMetres=[float(top.min()), float(top.max())],
    )
    return model, stats


def bake_detail(rng):
    print("Baking 3D wisps and Worley erosion", flush=True)
    n = DETAIL_SIZE
    curl = curl_field(n, 3.0, rng)
    grid = np.indices((n, n, n), dtype=np.float32)
    p3, p5, p9 = (spectral_noise(n, (k,)*3, rng) for k in (3, 5, 9))
    w4, w5, w6, w8, w10 = (worley(n, k, 3, rng) for k in (4, 5, 6, 8, 10))

    def warp(field, amplitude):
        return map_coordinates(field, tuple(axis + amplitude*delta for axis, delta in zip(grid, curl)),
                               order=1, mode="grid-wrap")

    def wisps(field, amplitude, exponent):
        warped = warp(field, amplitude)
        lo, hi = np.quantile(warped, [.01, .995])
        return np.clip((warped - lo) / (hi - lo), 0, 1)**exponent

    def erosion(billows):
        # The shader raises the erosion threshold for brighter B/A samples.
        # F1 leaves dark puff centers surrounded by bright cell boundaries.
        distance = 1 - warp(billows, 3.5)
        anchors = np.quantile(distance, [0, .10, .50, .90, 1])
        shape = PchipInterpolator(anchors, [0, .08, .40, .84, 1])
        return shape(distance)

    channels = (
        wisps(.64*p3 + .25*p5 - .55*w4, 13, 2.85),
        wisps(.53*p5 + .24*p9 - .60*w5, 10, 2.9),
        erosion(.56*w4 + .30*w6 + .14*w8),
        erosion(.50*w5 + .34*w8 + .16*w10),
    )
    return np.rint(255*np.stack(channels, axis=-1)).astype(np.uint8)


def seam_error(volume):
    """Compare wrapped trilinear samples near seams with whole-period shifts."""
    d, h, w, _ = volume.shape
    quarter = np.arange(16384, dtype=np.int32)
    x = (quarter * 977 % (4*w)) * .25 - 3.5
    y = (quarter * 581 % (4*h)) * .25 - 3.5
    z = (quarter * 227 % (4*d)) * .25 - .5
    error = 0.0
    for channel in range(4):
        data = volume[..., channel]
        reference = map_coordinates(data, (z, y, x), output=np.float64, order=1, mode="grid-wrap")
        shifts = [(0, 0, w), (0, h, 0)]
        if d == h == w:
            shifts.append((d, 0, 0))
        for dz, dy, dx in shifts:
            sample = map_coordinates(data, (z+dz, y+dy, x+dx),
                                     output=np.float64, order=1, mode="grid-wrap")
            error = max(error, float(abs(reference - sample).max()) / 255)
    return error


def audit_sheet(path, rows):
    gutter, title = 8, 22
    size = (max(sum(im.width + gutter for _, im in row) + gutter for row in rows),
            sum(max(im.height for _, im in row) + title + gutter for row in rows) + gutter)
    canvas = Image.new("RGB", size, "#14202b")
    pen = ImageDraw.Draw(canvas)
    y = gutter
    for row in rows:
        x = gutter
        for caption, image in row:
            pen.text((x, y+3), caption, fill="#eff4f8")
            canvas.paste(image, (x, y+title))
            x += image.width + gutter
        y += max(im.height for _, im in row) + title + gutter
    canvas.save(path)


def write_audits(directory, model, detail):
    directory.mkdir(exist_ok=True)
    r = model[..., 0]
    rgb = np.ascontiguousarray(model[..., :3])
    def vertical(image, width=SIZE):
        # The 25 m vertical samples are drawn with 2x exaggeration relative to
        # 48 m horizontal samples so the lowest band is legible at tile scale.
        height = round(2 * (width / SIZE) * DEPTH * DZ / DX)
        return Image.fromarray(image[::-1]).resize((width, height), Image.Resampling.BILINEAR)

    def horizontal(altitude):
        level = (altitude - BASE) / DZ - .5
        lower = int(level)
        a = level - lower
        return Image.fromarray(np.rint((1-a)*rgb[lower] + a*rgb[lower+1]).astype(np.uint8))

    cut = int(np.argmax(r.sum(axis=(0, 2))))
    detail_planes = [Image.fromarray(detail[64, ..., c]).resize((252, 252), Image.Resampling.BILINEAR)
                     for c in (2, 3)]
    audit_sheet(directory/"slices_v2.png", [
        [(f"Model RGB | XY at {h} m", horizontal(h)) for h in (850, 1250, 1750)],
        [(f"Model RGB | XZ at y = {(cut+.5)*DX:g} m (2x vertical)", vertical(rgb[:, cut], width=1024)),
         ("Detail B | 512 m", detail_planes[0]), ("Detail A | 512 m", detail_planes[1])],
        [("Model R at the same transect", vertical(r[:, cut])),
         ("Model G at the same transect", vertical(rgb[:, cut, :, 1]))],
    ])
    xy = r.max(axis=0)
    tiled = Image.fromarray(np.tile(xy, (2, 2))).resize((512, 512), Image.Resampling.BOX)
    audit_sheet(directory/"projections_v2.png", [
        [("XY | maximum R", Image.fromarray(xy)), ("XY | 2x2 periodic tiling", tiled)],
        [("XZ | maximum R (2x vertical)", vertical(r.max(axis=1))),
         ("YZ | maximum R (2x vertical)", vertical(r.max(axis=2)))],
    ])
