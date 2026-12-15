"""Fetch time-aligned multi-timestep NOAA GFS 0.25 deg + HRRR 2.5 km CONUS NetCDF-3 from UCAR THREDDS
and pack them into a compact MapZeta `MZWX v1` + `mapzeta.globalWeatherState.v2` package.

Attribution:
  - NOAA / NCEP Global Forecast System (GFS 0.25 deg) & High-Resolution Rapid Refresh (HRRR CONUS 2.5 km)
    served via NSF Unidata / UCAR THREDDS Data Server (public domain U.S. government meteorological data).

Usage:
  python tools/weather/fetchNoaaWeatherPackage.py
  python tools/weather/fetchNoaaWeatherPackage.py --frames 4 --step-hours 3 --quant balanced
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
import gzip
import http.client
import io
import json
from pathlib import Path
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import numpy as np
from PIL import Image

# Allow importing shared encoders/reprojectors directly from tools/unifiedCloudLab/generateGlobalCloudState.py.
_LAB_DIR = Path(__file__).resolve().parents[1] / 'unifiedCloudLab'
if str(_LAB_DIR) not in sys.path:
    sys.path.insert(0, str(_LAB_DIR))

import generateGlobalCloudState as ggcs  # noqa: E402

GFS_NCSS_BASE = 'https://thredds.ucar.edu/thredds/ncss/grid/grib/NCEP/GFS/Global_0p25deg/Best'
HRRR_NCSS_BASE = 'https://thredds.ucar.edu/thredds/ncss/grid/grib/NCEP/HRRR/CONUS_2p5km/Best'

GFS_CLOUD_VARS = [
    'Low_cloud_cover_low_cloud',
    'Medium_cloud_cover_middle_cloud',
    'High_cloud_cover_high_cloud',
]
GFS_PHYS_VARS = [
    'Convective_available_potential_energy_surface',
    'Precipitation_rate_surface',
    'Cloud_water_entire_atmosphere_single_layer',
]
GFS_SCALAR_VARS = GFS_CLOUD_VARS + GFS_PHYS_VARS
GFS_WIND_VARS = [
    'u-component_of_wind_height_above_ground',
    'v-component_of_wind_height_above_ground',
]

HRRR_CLOUD_VARS = [
    'Low_cloud_cover_low_cloud',
    'Medium_cloud_cover_middle_cloud',
    'High_cloud_cover_high_cloud',
]
HRRR_PHYS_VARS = [
    'Convective_available_potential_energy_surface',
    'Composite_reflectivity_entire_atmosphere',
    'Vertically_integrated_liquid_water_VIL_entire_atmosphere',
]
HRRR_WIND_VARS = [
    'u-component_of_wind_height_above_ground',
    'v-component_of_wind_height_above_ground',
]

# Default 26x16 deg active Central/Eastern CONUS nest (~2,400 x 1,780 km at native 2.5 km -> 1024x704,
# 10x sharper than GFS 0.25 deg's 104x64 grid over the same footprint; 100% inside HRRR LCC domain).
DEFAULT_HRRR_REGION = (-98.0, 27.0, -72.0, 43.0)


def _parse_iso_utc(s: str) -> datetime:
    clean = s.strip()
    if clean.endswith('Z'):
        clean = clean[:-1] + '+00:00'
    return datetime.fromisoformat(clean).astimezone(timezone.utc)


def _fmt_iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _query_timespan(ncss_base: str) -> tuple[datetime, datetime]:
    url = f'{ncss_base}/dataset.xml'
    req = urllib.request.Request(url, headers={'User-Agent': 'MapZeta-WeatherFetcher/1.0'})
    with urllib.request.urlopen(req, timeout=30) as resp:
        root = ET.fromstring(resp.read())
    ts = root.find('.//TimeSpan')
    if ts is None:
        raise RuntimeError(f'TimeSpan missing in {url}')
    begin_s = ts.findtext('begin')
    end_s = ts.findtext('end')
    if not begin_s or not end_s:
        raise RuntimeError(f'Incomplete TimeSpan in {url}')
    return _parse_iso_utc(begin_s), _parse_iso_utc(end_s)


def _select_aligned_times(
    gfs_span: tuple[datetime, datetime],
    hrrr_span: tuple[datetime, datetime],
    frame_count: int,
    step_hours: int,
) -> list[datetime]:
    overlap_start = max(gfs_span[0], hrrr_span[0])
    overlap_end = min(gfs_span[1], hrrr_span[1])
    safe_end = overlap_end - timedelta(hours=3)
    snapped_hour = (safe_end.hour // 3) * 3
    end_dt = safe_end.replace(hour=snapped_hour, minute=0, second=0, microsecond=0)
    span_hours = (frame_count - 1) * step_hours
    start_dt = end_dt - timedelta(hours=span_hours)
    if start_dt < overlap_start:
        raise RuntimeError(
            f'Insufficient GFS/HRRR overlap ({_fmt_iso_utc(overlap_start)} .. {_fmt_iso_utc(overlap_end)}) '
            f'for {frame_count} frames at {step_hours}h step.'
        )
    return [start_dt + timedelta(hours=i * step_hours) for i in range(frame_count)]


def _download_ncss(
    ncss_base: str,
    variables: list[str],
    time_iso: str,
    dest_path: Path,
    *,
    bbox: tuple[float, float, float, float] | None = None,
    vert_coord: float | None = None,
    force: bool = False,
) -> Path:
    if dest_path.is_file() and dest_path.stat().st_size > 1024 and not force:
        return dest_path
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    params: list[tuple[str, str]] = [('var', v) for v in variables]
    params.append(('time', time_iso))
    if bbox is not None:
        west, south, east, north = bbox
        params.extend([('west', str(west)), ('south', str(south)), ('east', str(east)), ('north', str(north))])
    if vert_coord is not None:
        params.append(('vertCoord', str(vert_coord)))
    params.append(('accept', 'netcdf3'))
    url = f'{ncss_base}?{urllib.parse.urlencode(params)}'
    tmp_path = dest_path.with_suffix(dest_path.suffix + '.part')

    last_err: Exception | None = None
    for attempt in range(1, 4):
        try:
            t0 = time.perf_counter()
            req = urllib.request.Request(
                url,
                headers={'User-Agent': 'MapZeta-WeatherFetcher/1.0', 'Accept-Encoding': 'gzip'},
            )
            with urllib.request.urlopen(req, timeout=90) as resp:
                is_gz = resp.headers.get('Content-Encoding', '').lower() == 'gzip'
                if is_gz:
                    data = gzip.decompress(resp.read())
                    tmp_path.write_bytes(data)
                else:
                    with tmp_path.open('wb') as fh:
                        while True:
                            chunk = resp.read(256 * 1024)
                            if not chunk:
                                break
                            fh.write(chunk)
            size_mb = tmp_path.stat().st_size / (1024.0 * 1024.0)
            tmp_path.replace(dest_path)
            print(f'  [OK] {dest_path.name} ({size_mb:.2f} MB) in {time.perf_counter() - t0:.1f}s', flush=True)
            return dest_path
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as exc:
            last_err = exc
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            if attempt < 3:
                wait_s = attempt * 3
                print(f'  [RETRY {attempt}/3] {dest_path.name}: {exc} (waiting {wait_s}s)', flush=True)
                time.sleep(wait_s)
    raise RuntimeError(f'Failed downloading {url}: {last_err}')


def _merge_wind_into_l1(
    base_l1: np.ndarray,
    wind_nc: Path,
    *,
    region: tuple[float, float, float, float] | None,
    target_size: tuple[int, int],
    wind_abs_max_mps: float,
) -> np.ndarray:
    with ggcs._NetCdfDatasetAdapter(wind_nc) as ds:
        avail = ds.variable_names()
        u_var = ggcs._pick_var(avail, None, ('u-component_of_wind_height_above_ground', 'u10', 'u'))
        v_var = ggcs._pick_var(avail, None, ('v-component_of_wind_height_above_ground', 'v10', 'v'))
        if u_var is None or v_var is None:
            return base_l1
        reproj = ggcs._build_spatial_reprojector(ds, avail, {}, u_var, region, False, target_size)
        time_axes = ggcs._collect_time_axes(ds, avail)
        raw_u = np.nan_to_num(
            ggcs._extract_2d_slice(ds, u_var, 0, reproj.y_dim, reproj.x_dim, None, time_axes=time_axes),
            nan=0.0,
            posinf=wind_abs_max_mps,
            neginf=-wind_abs_max_mps,
        )
        raw_v = np.nan_to_num(
            ggcs._extract_2d_slice(ds, v_var, 0, reproj.y_dim, reproj.x_dim, None, time_axes=time_axes),
            nan=0.0,
            posinf=wind_abs_max_mps,
            neginf=-wind_abs_max_mps,
        )
        u_g = reproj.sample(raw_u)
        v_g = reproj.sample(raw_v)
        if reproj.kind == 'projected':
            u_std = ggcs._decode_attr_str(ds.get_attrs(u_var).get('standard_name', '')).lower()
            if 'eastward' not in u_std:
                u_g, v_g = reproj.rotate_wind_to_earth(u_g, v_g)
        wu = np.clip(u_g / (2.0 * max(1e-3, wind_abs_max_mps)) + 0.5, 0.0, 1.0)
        wv = np.clip(v_g / (2.0 * max(1e-3, wind_abs_max_mps)) + 0.5, 0.0, 1.0)
        out = base_l1.copy()
        out[..., 2] = ggcs._round_half_up_u8(wu * 255.0)
        out[..., 3] = ggcs._round_half_up_u8(wv * 255.0)
        return out


def _compose_gfs_from_split_ncs(
    cloud_nc: Path,
    phys_nc: Path,
    wind_nc: Path,
    target_size: tuple[int, int],
    precip_max_mm_hr: float,
    lwp_max_kg_m2: float,
    wind_abs_max_mps: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Combine split GFS cloud + CAPE/precip/LWP + 10m wind NetCDF-3 files into global 2:1 (L0, L1) RGBA8."""
    with ggcs._NetCdfDatasetAdapter(cloud_nc) as ds_c:
        avail_c = ds_c.variable_names()
        cl_v = ggcs._pick_var(avail_c, None, ('low_cloud_cover_low_cloud', 'lcc'))
        cm_v = ggcs._pick_var(avail_c, None, ('medium_cloud_cover_middle_cloud', 'mcc'))
        ch_v = ggcs._pick_var(avail_c, None, ('high_cloud_cover_high_cloud', 'hcc'))
        assert cl_v and cm_v and ch_v
        reproj_c = ggcs._build_spatial_reprojector(ds_c, avail_c, {}, cl_v, None, False, target_size)
        t_c = ggcs._collect_time_axes(ds_c, avail_c)
        cl_g = np.clip(
            reproj_c.sample(
                ggcs._normalize_fraction(
                    ggcs._extract_2d_slice(ds_c, cl_v, 0, reproj_c.y_dim, reproj_c.x_dim, None, time_axes=t_c),
                    ds_c.get_attrs(cl_v),
                )
            ),
            0.0,
            1.0,
        )
        cm_g = np.clip(
            reproj_c.sample(
                ggcs._normalize_fraction(
                    ggcs._extract_2d_slice(ds_c, cm_v, 0, reproj_c.y_dim, reproj_c.x_dim, None, time_axes=t_c),
                    ds_c.get_attrs(cm_v),
                )
            ),
            0.0,
            1.0,
        )
        ch_g = np.clip(
            reproj_c.sample(
                ggcs._normalize_fraction(
                    ggcs._extract_2d_slice(ds_c, ch_v, 0, reproj_c.y_dim, reproj_c.x_dim, None, time_axes=t_c),
                    ds_c.get_attrs(ch_v),
                )
            ),
            0.0,
            1.0,
        )

    with ggcs._NetCdfDatasetAdapter(phys_nc) as ds_p:
        avail_p = ds_p.variable_names()
        cape_v = ggcs._pick_var(avail_p, None, ('convective_available_potential_energy_surface', 'cape'))
        pr_v = ggcs._pick_var(avail_p, None, ('precipitation_rate_surface', 'prate', 'tp'))
        lw_v = ggcs._pick_var(avail_p, None, ('cloud_water_entire_atmosphere_single_layer', 'tclw', 'lwp'))
        assert cape_v and pr_v and lw_v
        reproj_p = ggcs._build_spatial_reprojector(ds_p, avail_p, {}, cape_v, None, False, target_size)
        t_p = ggcs._collect_time_axes(ds_p, avail_p)

        raw_cape = np.nan_to_num(
            ggcs._extract_2d_slice(ds_p, cape_v, 0, reproj_p.y_dim, reproj_p.x_dim, None, time_axes=t_p),
            nan=0.0,
            posinf=5000.0,
            neginf=0.0,
        )
        cv_g = np.clip(
            reproj_p.sample(
                np.clip(np.log1p(np.maximum(0.0, raw_cape) / 120.0) / np.log1p(3000.0 / 120.0), 0.0, 1.0).astype(np.float32)
            ),
            0.0,
            1.0,
        )
        raw_pr = np.nan_to_num(
            ggcs._extract_2d_slice(ds_p, pr_v, 0, reproj_p.y_dim, reproj_p.x_dim, None, time_axes=t_p),
            nan=0.0,
            posinf=precip_max_mm_hr,
            neginf=0.0,
        )
        pr_units = ggcs._decode_attr_str(ds_p.get_attrs(pr_v).get('units', '')).lower().replace(' ', '')
        if ('s-1' in pr_units or '/s' in pr_units) and ('kg' in pr_units or 'mm' in pr_units):
            raw_pr = raw_pr * 3600.0
        pr_g = np.maximum(0.0, reproj_p.sample(raw_pr))
        pr = np.clip(np.log1p(pr_g) / np.log1p(max(1e-3, precip_max_mm_hr)), 0.0, 1.0)

        raw_lw = np.nan_to_num(
            ggcs._extract_2d_slice(ds_p, lw_v, 0, reproj_p.y_dim, reproj_p.x_dim, None, time_axes=t_p),
            nan=0.0,
            posinf=lwp_max_kg_m2,
            neginf=0.0,
        )
        lw_g = np.maximum(0.0, reproj_p.sample(raw_lw))
        lw = np.clip(np.sqrt(lw_g / max(1e-4, lwp_max_kg_m2)), 0.0, 1.0)

        # Physically consistent nimbostratus base continuity inside active heavy-precipitation cores:
        # NWP diagnostic LCDC (<800 hPa) can drop locally when convective cloud base sits just above
        # 800 hPa even while precipitation, liquid water path, and mid-level cloud are saturated.
        # Coupling is strictly gated on active rain + high liquid water + closed mid-level cloud so dry
        # frontal rifts and fair-weather gaps (precip == 0) remain 100% untouched.
        rain_core = np.clip((pr - 0.22) / 0.45, 0.0, 1.0) * np.clip((lw - 0.35) / 0.40, 0.0, 1.0)
        rain_base_floor = rain_core * np.clip((cm_g - 0.45) / 0.45, 0.0, 1.0) * 0.94
        cl_g = np.maximum(cl_g, rain_base_floor)

    l0_u8 = np.clip(ggcs._round_half_up_u8(np.stack([cl_g, cm_g, ch_g, cv_g], axis=-1) * 255.0), 0, 255)
    l1_init = np.clip(
        ggcs._round_half_up_u8(np.stack([pr, lw, np.full_like(pr, 0.5), np.full_like(pr, 0.5)], axis=-1) * 255.0),
        0,
        255,
    )
    l1_u8 = _merge_wind_into_l1(
        l1_init, wind_nc, region=None, target_size=target_size, wind_abs_max_mps=wind_abs_max_mps
    )
    return l0_u8, l1_u8


def _sample_global_lwp_for_region(
    gfs_l1_u8: np.ndarray,
    region: tuple[float, float, float, float],
    target_size: tuple[int, int],
    lwp_max_kg_m2: float,
) -> np.ndarray:
    """Bilinearly sample aligned global GFS cloud-water LWP (kg/m^2) onto the HRRR regional grid."""
    west, south, east, north = region
    out_w, out_h = target_size
    gfs_lwp_norm = gfs_l1_u8[..., 1].astype(np.float32) * (1.0 / 255.0)
    gfs_lwp_kg_m2 = (gfs_lwp_norm * gfs_lwp_norm) * max(1e-4, lwp_max_kg_m2)
    tgt_lons = np.deg2rad(west + (np.arange(out_w, dtype=np.float32) + 0.5) * ((east - west) / out_w))
    tgt_lats = np.deg2rad(north - (np.arange(out_h, dtype=np.float32) + 0.5) * ((north - south) / out_h))
    lon2d, lat2d = np.meshgrid(tgt_lons, tgt_lats)
    return np.maximum(0.0, ggcs._bilinear_sample_equirect(gfs_lwp_kg_m2, lon2d, lat2d)).astype(np.float32)


def _compose_hrrr_from_split_ncs(
    cloud_nc: Path,
    phys_nc: Path,
    wind_nc: Path,
    region: tuple[float, float, float, float],
    target_size: tuple[int, int],
    precip_max_mm_hr: float,
    lwp_max_kg_m2: float,
    wind_abs_max_mps: float,
    gfs_l1_u8: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Combine split HRRR cloud + CAPE/REFC/VIL + 10m wind NetCDF-3 files into aligned (L0, L1) RGBA8 arrays."""
    # 1) Cloud covers (CL/CM/CH) via shared CF-projected reprojector.
    with ggcs._NetCdfDatasetAdapter(cloud_nc) as ds_c:
        avail_c = ds_c.variable_names()
        cl_v = ggcs._pick_var(avail_c, None, ('low_cloud_cover_low_cloud', 'lcc'))
        cm_v = ggcs._pick_var(avail_c, None, ('medium_cloud_cover_middle_cloud', 'mcc'))
        ch_v = ggcs._pick_var(avail_c, None, ('high_cloud_cover_high_cloud', 'hcc'))
        assert cl_v and cm_v and ch_v
        reproj = ggcs._build_spatial_reprojector(ds_c, avail_c, {}, cl_v, region, False, target_size)
        t_axes_c = ggcs._collect_time_axes(ds_c, avail_c)
        cl = ggcs._normalize_fraction(
            ggcs._extract_2d_slice(ds_c, cl_v, 0, reproj.y_dim, reproj.x_dim, None, time_axes=t_axes_c),
            ds_c.get_attrs(cl_v),
        )
        cm = ggcs._normalize_fraction(
            ggcs._extract_2d_slice(ds_c, cm_v, 0, reproj.y_dim, reproj.x_dim, None, time_axes=t_axes_c),
            ds_c.get_attrs(cm_v),
        )
        ch = ggcs._normalize_fraction(
            ggcs._extract_2d_slice(ds_c, ch_v, 0, reproj.y_dim, reproj.x_dim, None, time_axes=t_axes_c),
            ds_c.get_attrs(ch_v),
        )
        cl_g = np.clip(reproj.sample(cl), 0.0, 1.0)
        extrap_pct = reproj.last_extrap_frac * 100.0
        cm_g = np.clip(reproj.sample(cm), 0.0, 1.0)
        ch_g = np.clip(reproj.sample(ch), 0.0, 1.0)

    # 2) CAPE + Composite Reflectivity (dBZ -> Marshall-Palmer Z-R precip + convective core) + VIL (LWP).
    with ggcs._NetCdfDatasetAdapter(phys_nc) as ds_p:
        avail_p = ds_p.variable_names()
        cape_v = ggcs._pick_var(avail_p, None, ('convective_available_potential_energy_surface', 'cape'))
        refc_v = ggcs._pick_var(avail_p, None, ('composite_reflectivity_entire_atmosphere', 'refc'))
        vil_v = ggcs._pick_var(avail_p, None, ('vertically_integrated_liquid_water_vil_entire_atmosphere', 'vil'))
        assert cape_v and refc_v and vil_v
        reproj_p = ggcs._build_spatial_reprojector(ds_p, avail_p, {}, refc_v, region, False, target_size)
        t_axes_p = ggcs._collect_time_axes(ds_p, avail_p)

        raw_cape = np.nan_to_num(
            ggcs._extract_2d_slice(ds_p, cape_v, 0, reproj_p.y_dim, reproj_p.x_dim, None, time_axes=t_axes_p),
            nan=0.0,
            posinf=5000.0,
            neginf=0.0,
        )
        raw_refc = ggcs._extract_2d_slice(ds_p, refc_v, 0, reproj_p.y_dim, reproj_p.x_dim, None, time_axes=t_axes_p)
        refc_dbz = np.where(np.isfinite(raw_refc), raw_refc, -30.0).astype(np.float32)
        raw_vil = np.nan_to_num(
            ggcs._extract_2d_slice(ds_p, vil_v, 0, reproj_p.y_dim, reproj_p.x_dim, None, time_axes=t_axes_p),
            nan=0.0,
            posinf=lwp_max_kg_m2,
            neginf=0.0,
        )

        cape_conv = np.clip(np.log1p(np.maximum(0.0, raw_cape) / 120.0) / np.log1p(3000.0 / 120.0), 0.0, 1.0)
        radar_conv = ggcs.smoothstep(26.0, 50.0, refc_dbz) * 0.92
        cv_g = np.clip(reproj_p.sample(np.maximum(cape_conv, radar_conv).astype(np.float32)), 0.0, 1.0)

        z_lin = np.where(refc_dbz >= 5.0, np.power(10.0, np.clip(refc_dbz, -10.0, 75.0) * 0.1), 0.0)
        raw_pr = np.where(z_lin > 0.0, np.power(z_lin / 200.0, 1.0 / 1.6), 0.0).astype(np.float32)
        pr_g = np.clip(reproj_p.sample(raw_pr), 0.0, precip_max_mm_hr)
        pr = np.clip(np.log1p(pr_g) / np.log1p(max(1e-3, precip_max_mm_hr)), 0.0, 1.0)

        lw_g = np.maximum(0.0, reproj_p.sample(raw_vil))
        # HRRR VIL captures convective/precipitating liquid water well but omits non-precipitating stratiform
        # cloud droplets. Fuse time-aligned GFS cloud-water background gated strictly by HRRR 2.5 km cloud presence
        # so clear-sky rifts stay 0 while stratiform cloud decks match global optical-depth continuity seamlessly.
        if gfs_l1_u8 is not None:
            gfs_bg_lwp = _sample_global_lwp_for_region(gfs_l1_u8, region, target_size, lwp_max_kg_m2)
            hrrr_cloud_mask = ggcs.smoothstep(0.06, 0.42, np.maximum(cl_g, cm_g * 0.78))
            lw_g = np.maximum(lw_g, gfs_bg_lwp * hrrr_cloud_mask)
        lw = np.clip(np.sqrt(lw_g / max(1e-4, lwp_max_kg_m2)), 0.0, 1.0)

        # Physically consistent nimbostratus base continuity inside active heavy-precipitation cores:
        # NWP diagnostic LCDC (<800 hPa) can drop locally when convective cloud base sits just above
        # 800 hPa even while precipitation, liquid water path, and mid-level cloud are saturated.
        # Coupling is strictly gated on active rain + high liquid water + closed mid-level cloud so dry
        # frontal rifts and fair-weather gaps (precip == 0) remain 100% untouched.
        rain_core = np.clip((pr - 0.22) / 0.45, 0.0, 1.0) * np.clip((lw - 0.35) / 0.40, 0.0, 1.0)
        rain_base_floor = rain_core * np.clip((cm_g - 0.45) / 0.45, 0.0, 1.0) * 0.94
        cl_g = np.maximum(cl_g, rain_base_floor)

    l0_u8 = np.clip(ggcs._round_half_up_u8(np.stack([cl_g, cm_g, ch_g, cv_g], axis=-1) * 255.0), 0, 255)
    l1_init = np.clip(
        ggcs._round_half_up_u8(
            np.stack([pr, lw, np.full_like(pr, 0.5), np.full_like(pr, 0.5)], axis=-1) * 255.0
        ),
        0,
        255,
    )
    l1_u8 = _merge_wind_into_l1(
        l1_init, wind_nc, region=region, target_size=target_size, wind_abs_max_mps=wind_abs_max_mps
    )
    print(
        f'  HRRR reprojected {reproj.src_shape[1]}x{reproj.src_shape[0]} -> {target_size[0]}x{target_size[1]} '
        f'region={region} (out-of-domain: {extrap_pct:.2f}%)',
        flush=True,
    )
    return l0_u8, l1_u8


def _box_downsample_float(arr: np.ndarray, out_w: int, out_h: int) -> np.ndarray:
    """Area-preserving box downsample of a 2D float32 physical field onto (out_h, out_w)."""
    return np.asarray(
        Image.fromarray(arr.astype(np.float32), mode='F').resize((out_w, out_h), Image.Resampling.BOX),
        dtype=np.float32,
    )


def _fuse_region_into_global_pyramid(
    gfs_l0_u8: np.ndarray,
    gfs_l1_u8: np.ndarray,
    hrrr_l0_u8: np.ndarray,
    hrrr_l1_u8: np.ndarray,
    region: tuple[float, float, float, float],
    feather_deg: float,
    precip_max_mm_hr: float,
    lwp_max_kg_m2: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Build a LOD-consistent global parent tile by area/mass-conserving downsampling of the child region.

    Guarantees that descending across the regional mount altitude (e.g. 2,800 -> 1,456 km) only sharpens
    25 km -> 2.5 km detail without morphing or dissolving cloud structures, while preserving the raw
    unfused global GFS files separately for pure GFS vs HRRR A/B comparisons.
    """
    west, south, east, north = region
    gh, gw, _ = gfs_l0_u8.shape
    out_l0 = gfs_l0_u8.astype(np.float32) * (1.0 / 255.0)
    out_l1 = gfs_l1_u8.astype(np.float32) * (1.0 / 255.0)

    # Exact global index span covered by the regional bounding box (equirectangular [-180..180] x [90..-90]).
    x0 = max(0, int(np.floor((west + 180.0) / 360.0 * gw)))
    x1 = min(gw, int(np.ceil((east + 180.0) / 360.0 * gw)))
    y0 = max(0, int(np.floor((90.0 - north) / 180.0 * gh)))
    y1 = min(gh, int(np.ceil((90.0 - south) / 180.0 * gh)))
    sub_w = x1 - x0
    sub_h = y1 - y0
    if sub_w <= 0 or sub_h <= 0:
        return gfs_l0_u8.copy(), gfs_l1_u8.copy()

    # Decode child region to physical units before area-conserving box integration.
    h0 = hrrr_l0_u8.astype(np.float32) * (1.0 / 255.0)
    h1 = hrrr_l1_u8.astype(np.float32) * (1.0 / 255.0)
    log_p_scale = float(np.log1p(max(1e-3, precip_max_mm_hr)))
    h_rain_mmh = np.expm1(h1[..., 0] * log_p_scale)
    h_lwp_kg = (h1[..., 1] * h1[..., 1]) * max(1e-4, lwp_max_kg_m2)

    ds_l0 = np.stack([_box_downsample_float(h0[..., c], sub_w, sub_h) for c in range(4)], axis=-1)
    ds_rain_mmh = np.maximum(0.0, _box_downsample_float(h_rain_mmh, sub_w, sub_h))
    ds_lwp_kg = np.maximum(0.0, _box_downsample_float(h_lwp_kg, sub_w, sub_h))
    ds_wind_u = _box_downsample_float(h1[..., 2], sub_w, sub_h)
    ds_wind_v = _box_downsample_float(h1[..., 3], sub_w, sub_h)

    # Exact runtime smoothstep feather weights matching unifiedCloudWeather.wgsl (1.5 deg border).
    lon_centers = -180.0 + (np.arange(x0, x1, dtype=np.float32) + 0.5) * (360.0 / gw)
    lat_centers = 90.0 - (np.arange(y0, y1, dtype=np.float32) + 0.5) * (180.0 / gh)
    lon2d, lat2d = np.meshgrid(lon_centers, lat_centers)
    u = (lon2d - west) / max(1e-5, east - west)
    v = (north - lat2d) / max(1e-5, north - south)
    fu = min(0.45, feather_deg / max(1e-5, east - west))
    fv = min(0.45, feather_deg / max(1e-5, north - south))
    in_bounds = (u >= 0.0) & (u <= 1.0) & (v >= 0.0) & (v <= 1.0)
    edge_u = np.minimum(u, 1.0 - u)
    edge_v = np.minimum(v, 1.0 - v)
    w = np.where(in_bounds, ggcs.smoothstep(0.0, fu, edge_u) * ggcs.smoothstep(0.0, fv, edge_v), 0.0).astype(np.float32)

    # Blend L0 fractions & wind linearly; blend LWP mass and rain rate in physical space before re-encoding.
    sub_g0 = out_l0[y0:y1, x0:x1, :]
    out_l0[y0:y1, x0:x1, :] = sub_g0 * (1.0 - w[..., None]) + ds_l0 * w[..., None]

    sub_g1 = out_l1[y0:y1, x0:x1, :]
    g_rain_mmh = np.expm1(sub_g1[..., 0] * log_p_scale)
    g_lwp_kg = (sub_g1[..., 1] * sub_g1[..., 1]) * max(1e-4, lwp_max_kg_m2)
    mix_rain_mmh = np.maximum(0.0, g_rain_mmh * (1.0 - w) + ds_rain_mmh * w)
    mix_lwp_kg = np.maximum(0.0, g_lwp_kg * (1.0 - w) + ds_lwp_kg * w)
    out_l1[y0:y1, x0:x1, 0] = np.clip(np.log1p(mix_rain_mmh) / log_p_scale, 0.0, 1.0)
    out_l1[y0:y1, x0:x1, 1] = np.clip(np.sqrt(mix_lwp_kg / max(1e-4, lwp_max_kg_m2)), 0.0, 1.0)
    out_l1[y0:y1, x0:x1, 2] = sub_g1[..., 2] * (1.0 - w) + ds_wind_u * w
    out_l1[y0:y1, x0:x1, 3] = sub_g1[..., 3] * (1.0 - w) + ds_wind_v * w

    fused_l0 = np.clip(ggcs._round_half_up_u8(out_l0 * 255.0), 0, 255)
    fused_l1 = np.clip(ggcs._round_half_up_u8(out_l1 * 255.0), 0, 255)
    return fused_l0, fused_l1


def _measure_encoded_bytes(l0_u8: np.ndarray, l1_u8: np.ndarray) -> tuple[int, int]:
    png_bytes = 0
    webp_bytes = 0
    for arr in (l0_u8, l1_u8):
        im = Image.fromarray(arr, mode='RGBA')
        buf_p = io.BytesIO()
        im.save(buf_p, format='PNG', compress_level=4)
        png_bytes += buf_p.tell()
        buf_w = io.BytesIO()
        im.save(buf_w, format='WEBP', lossless=True, quality=100, method=6, exact=True)
        webp_bytes += buf_w.tell()
    return png_bytes, webp_bytes


def _find_best_storm_hotspots(
    hrrr_l0: np.ndarray,
    hrrr_l1: np.ndarray,
    region: tuple[float, float, float, float],
    top_k: int = 5,
) -> list[dict[str, float]]:
    west, south, east, north = region
    h, w, _ = hrrr_l0.shape
    cl = hrrr_l0[..., 0].astype(np.float32) / 255.0
    cm = hrrr_l0[..., 1].astype(np.float32) / 255.0
    ch = hrrr_l0[..., 2].astype(np.float32) / 255.0
    cv = hrrr_l0[..., 3].astype(np.float32) / 255.0
    pr = hrrr_l1[..., 0].astype(np.float32) / 255.0
    lw = hrrr_l1[..., 1].astype(np.float32) / 255.0

    margin_y, margin_x = max(24, h // 10), max(48, w // 10)
    score = pr * 2.2 + lw * 1.4 + cv * 0.9 + cl * 0.4 + cm * 0.35 + ch * 0.25
    gy = np.abs(np.diff(cl + 0.5 * cm, axis=0, prepend=cl[:1]))
    gx = np.abs(np.diff(cl + 0.5 * cm, axis=1, prepend=cl[:, :1]))
    score = score + (gx + gy) * 1.6
    score[:margin_y, :] = -1.0
    score[-margin_y:, :] = -1.0
    score[:, :margin_x] = -1.0
    score[:, -margin_x:] = -1.0

    step = 32
    picked: list[dict[str, float]] = []
    work = score.copy()
    for _ in range(top_k):
        flat_idx = int(np.argmax(work))
        if work.flat[flat_idx] <= 0.0:
            break
        py, px = divmod(flat_idx, w)
        lon = west + (px + 0.5) * ((east - west) / w)
        lat = north - (py + 0.5) * ((north - south) / h)
        picked.append(
            {
                'lonDeg': round(float(lon), 3),
                'latDeg': round(float(lat), 3),
                'cl': round(float(cl[py, px]), 3),
                'cm': round(float(cm[py, px]), 3),
                'ch': round(float(ch[py, px]), 3),
                'conv': round(float(cv[py, px]), 3),
                'precipNorm': round(float(pr[py, px]), 3),
                'lwpNorm': round(float(lw[py, px]), 3),
                'score': round(float(score[py, px]), 3),
            }
        )
        y0, y1 = max(0, py - step * 3), min(h, py + step * 3)
        x0, x1 = max(0, px - step * 3), min(w, px + step * 3)
        work[y0:y1, x0:x1] = -1.0
    return picked


def main() -> None:
    parser = argparse.ArgumentParser(
        description='Fetch real time-aligned NOAA GFS 0.25 deg + HRRR 2.5 km CONUS and pack as MZWX v1 + manifest v2.'
    )
    parser.add_argument('--out-dir', type=Path, default=Path('.tmp/.assets/unifiedCloudLab/real_gfs_hrrr'))
    parser.add_argument('--cache-dir', type=Path, default=Path('.tmp/.assets/unifiedCloudLab/raw_nc'))
    parser.add_argument('--frames', type=int, default=4, help='Number of time-aligned synoptic frames to fetch.')
    parser.add_argument('--step-hours', type=int, default=3, help='Forecast hour spacing between consecutive frames.')
    parser.add_argument('--times', type=str, default=None, help='Optional explicit comma-separated UTC ISO timestamps.')
    parser.add_argument('--quant', choices=['lossless', 'balanced', 'compact'], default='balanced')
    parser.add_argument('--delta-gop', type=int, default=4, help='MZWX GOP length (frame 0 I-frame, 1..N-1 P-frames).')
    parser.add_argument('--global-grid', type=str, default='1440x720', help='Global GFS equirectangular size WxH.')
    parser.add_argument('--hrrr-grid', type=str, default='1024x704', help='HRRR regional equirectangular size WxH.')
    parser.add_argument(
        '--hrrr-region',
        type=float,
        nargs=4,
        metavar=('WEST', 'SOUTH', 'EAST', 'NORTH'),
        default=list(DEFAULT_HRRR_REGION),
    )
    parser.add_argument('--preview-grid', type=str, default='512x256')
    parser.add_argument('--workers', type=int, default=6, help='Parallel NCSS download workers.')
    parser.add_argument('--force-download', action='store_true')
    parser.add_argument('--skip-benchmark', action='store_true', help='Skip slow PNG/WebP comparison encoding.')
    args = parser.parse_args()

    out_dir: Path = args.out_dir
    cache_dir: Path = args.cache_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    cache_dir.mkdir(parents=True, exist_ok=True)

    global_size = ggcs._parse_grid(args.global_grid)
    hrrr_size = ggcs._parse_grid(args.hrrr_grid)
    preview_size = ggcs._parse_grid(args.preview_grid)
    assert global_size is not None and hrrr_size is not None
    hrrr_region = tuple(float(v) for v in args.hrrr_region)
    assert len(hrrr_region) == 4
    # Pad NCSS query bbox by 1.5 deg to absorb Lambert Conformal boundary curvature cleanly.
    hrrr_query_bbox = (
        max(-129.0, hrrr_region[0] - 1.5),
        max(20.5, hrrr_region[1] - 1.5),
        min(-61.5, hrrr_region[2] + 1.5),
        min(52.0, hrrr_region[3] + 1.5),
    )
    region_tag = f'{int(abs(hrrr_region[0]))}w_{int(hrrr_region[1])}n_{int(abs(hrrr_region[2]))}w_{int(hrrr_region[3])}n'
    quant_bits = ggcs.MZWX_QUANT_PRESETS[args.quant]
    delta_gop = max(1, int(args.delta_gop))

    t_start = time.perf_counter()
    if args.times:
        target_times = [_parse_iso_utc(s) for s in args.times.split(',') if s.strip()]
    else:
        print('Querying live UCAR THREDDS TimeSpan for GFS 0.25 deg and HRRR 2.5 km CONUS...', flush=True)
        gfs_span = _query_timespan(GFS_NCSS_BASE)
        hrrr_span = _query_timespan(HRRR_NCSS_BASE)
        print(f'  GFS  TimeSpan: {_fmt_iso_utc(gfs_span[0])} -> {_fmt_iso_utc(gfs_span[1])}', flush=True)
        print(f'  HRRR TimeSpan: {_fmt_iso_utc(hrrr_span[0])} -> {_fmt_iso_utc(hrrr_span[1])}', flush=True)
        target_times = _select_aligned_times(gfs_span, hrrr_span, args.frames, args.step_hours)

    iso_list = [_fmt_iso_utc(dt) for dt in target_times]
    print(f'Selected {len(iso_list)} time-aligned GFS+HRRR frames: {iso_list}', flush=True)
    print(f'HRRR 2.5 km region: {hrrr_region} -> output grid {hrrr_size[0]}x{hrrr_size[1]}', flush=True)

    # Queue all NetCDF-3 downloads concurrently across frames & variable groups.
    jobs: list[tuple[str, list[str], str, Path, tuple[float, float, float, float] | None, float | None]] = []
    frame_paths: list[dict[str, Path]] = []
    for time_iso in iso_list:
        stamp = time_iso.replace(':', '').replace('-', '')
        p_gfs_s = cache_dir / f'gfs_0p25_scalar_{stamp}.nc'
        p_gfs_c = cache_dir / f'gfs_0p25_cloud_{stamp}.nc'
        p_gfs_p = cache_dir / f'gfs_0p25_phys_{stamp}.nc'
        p_gfs_w = cache_dir / f'gfs_0p25_wind10_{stamp}.nc'
        p_hrrr_c = cache_dir / f'hrrr_{region_tag}_cloud_{stamp}.nc'
        p_hrrr_p = cache_dir / f'hrrr_{region_tag}_phys_{stamp}.nc'
        p_hrrr_w = cache_dir / f'hrrr_{region_tag}_wind10_{stamp}.nc'
        use_cached_combined_gfs = p_gfs_s.is_file() and p_gfs_s.stat().st_size > 1024 and not args.force_download
        frame_paths.append(
            {
                'gfs_s': p_gfs_s if use_cached_combined_gfs else None,  # type: ignore[dict-item]
                'gfs_c': p_gfs_c,
                'gfs_p': p_gfs_p,
                'gfs_w': p_gfs_w,
                'hrrr_c': p_hrrr_c,
                'hrrr_p': p_hrrr_p,
                'hrrr_w': p_hrrr_w,
            }
        )
        if not use_cached_combined_gfs:
            jobs.append((GFS_NCSS_BASE, GFS_CLOUD_VARS, time_iso, p_gfs_c, None, None))
            jobs.append((GFS_NCSS_BASE, GFS_PHYS_VARS, time_iso, p_gfs_p, None, None))
        jobs.append((GFS_NCSS_BASE, GFS_WIND_VARS, time_iso, p_gfs_w, None, 10.0))
        jobs.append((HRRR_NCSS_BASE, HRRR_CLOUD_VARS, time_iso, p_hrrr_c, hrrr_query_bbox, None))
        jobs.append((HRRR_NCSS_BASE, HRRR_PHYS_VARS, time_iso, p_hrrr_p, hrrr_query_bbox, None))
        jobs.append((HRRR_NCSS_BASE, HRRR_WIND_VARS, time_iso, p_hrrr_w, hrrr_query_bbox, 10.0))

    print(f'Downloading {len(jobs)} NetCDF-3 slices ({args.workers} parallel workers; cached files skipped)...', flush=True)
    with ThreadPoolExecutor(max_workers=max(1, int(args.workers))) as pool:
        futs = [
            pool.submit(_download_ncss, base, vs, t_iso, dest, bbox=bb, vert_coord=vc, force=args.force_download)
            for (base, vs, t_iso, dest, bb, vc) in jobs
        ]
        for fut in as_completed(futs):
            fut.result()

    precip_max = 64.0
    lwp_max = 2.5
    wind_max = 60.0
    layer1_scale = {
        'precipMaxMmHr': precip_max,
        'precipEncoding': 'log1p',
        'lwpMaxKgM2': lwp_max,
        'lwpEncoding': 'sqrt',
        'windAbsMaxMps': wind_max,
        'windEncoding': 'linear',
    }

    gfs_key_state: dict[str, object] | None = None
    gfs_key_idx: int | None = None
    pyr_key_state: dict[str, object] | None = None
    pyr_key_idx: int | None = None
    hrrr_key_state: dict[str, object] | None = None
    hrrr_key_idx: int | None = None

    manifest_frames: list[dict[str, object]] = []
    gfs_only_frames: list[dict[str, object]] = []
    bench_rows: list[dict[str, object]] = []
    hrrr_frame0_l0: np.ndarray | None = None
    hrrr_frame0_l1: np.ndarray | None = None

    for idx, time_iso in enumerate(iso_list):
        fp = frame_paths[idx]
        print(f'\n[{idx + 1}/{len(iso_list)}] Packing {time_iso} ...', flush=True)

        # --- 1) Raw Global GFS 0.25 deg (retained separately for pure GFS vs HRRR A/B comparison) ---
        if fp.get('gfs_s') is not None:
            gfs_frames, _, _ = ggcs.convert_netcdf_frames(
                src_path=fp['gfs_s'],
                time_index=0,
                all_times=False,
                var_overrides={},
                region=None,
                target_size=global_size,
                include_layer1=True,
                precip_max_mm_hr=precip_max,
                lwp_max_kg_m2=lwp_max,
                wind_abs_max_mps=wind_max,
            )
            _, gfs_l0, gfs_l1, _ = gfs_frames[0]
            assert gfs_l1 is not None
            gfs_l1 = _merge_wind_into_l1(
                gfs_l1, fp['gfs_w'], region=None, target_size=global_size, wind_abs_max_mps=wind_max
            )
        else:
            gfs_l0, gfs_l1 = _compose_gfs_from_split_ncs(
                fp['gfs_c'], fp['gfs_p'], fp['gfs_w'], global_size, precip_max, lwp_max, wind_max
            )

        gfs_i_bytes, gfs_enc_state = ggcs.encode_mzwx_v1(
            gfs_l0, gfs_l1, quant_bits=quant_bits, predictor='auto', deflate=True, delta_base=None
        )
        gfs_use_delta = False
        gfs_pkg_bytes = gfs_i_bytes
        if delta_gop > 1 and (idx % delta_gop) != 0 and gfs_key_state is not None:
            gfs_p_bytes, _ = ggcs.encode_mzwx_v1(
                gfs_l0,
                gfs_l1,
                quant_bits=quant_bits,
                predictor='auto',
                deflate=True,
                delta_base=gfs_key_state,  # type: ignore[arg-type]
            )
            # Only emit P-frame delta when inter-frame motion is small enough to save >=5% over standalone I-frame.
            if len(gfs_p_bytes) <= int(len(gfs_i_bytes) * 0.95):
                gfs_use_delta = True
                gfs_pkg_bytes = gfs_p_bytes
        gfs_pkg_file = out_dir / f'gfs_global_t{idx:02d}.mzwx'
        gfs_pkg_file.write_bytes(gfs_pkg_bytes)
        if not gfs_use_delta:
            gfs_key_state = gfs_enc_state
            gfs_key_idx = idx

        raw_preview_name: str | None = None
        if preview_size is not None and idx == 0:
            pw, ph = preview_size
            prev_u8 = np.asarray(
                Image.fromarray(gfs_l0, mode='RGBA').resize((pw, ph), Image.Resampling.BOX),
                dtype=np.uint8,
            )
            prev_bytes, _ = ggcs.encode_mzwx_v1(prev_u8, None, quant_bits=quant_bits, predictor='avg', deflate=True)
            prev_file = out_dir / f'gfs_global_t{idx:02d}_preview.mzwx'
            prev_file.write_bytes(prev_bytes)
            raw_preview_name = prev_file.name

        # --- 2) Regional HRRR 2.5 km ---
        hrrr_l0, hrrr_l1 = _compose_hrrr_from_split_ncs(
            fp['hrrr_c'],
            fp['hrrr_p'],
            fp['hrrr_w'],
            hrrr_region,  # type: ignore[arg-type]
            hrrr_size,
            precip_max,
            lwp_max,
            wind_max,
            gfs_l1_u8=gfs_l1,
        )
        if idx == 0:
            hrrr_frame0_l0 = hrrr_l0
            hrrr_frame0_l1 = hrrr_l1

        hrrr_i_bytes, hrrr_enc_state = ggcs.encode_mzwx_v1(
            hrrr_l0, hrrr_l1, quant_bits=quant_bits, predictor='auto', deflate=True, delta_base=None
        )
        hrrr_use_delta = False
        hrrr_pkg_bytes = hrrr_i_bytes
        if delta_gop > 1 and (idx % delta_gop) != 0 and hrrr_key_state is not None:
            hrrr_p_bytes, _ = ggcs.encode_mzwx_v1(
                hrrr_l0,
                hrrr_l1,
                quant_bits=quant_bits,
                predictor='auto',
                deflate=True,
                delta_base=hrrr_key_state,  # type: ignore[arg-type]
            )
            if len(hrrr_p_bytes) <= int(len(hrrr_i_bytes) * 0.95):
                hrrr_use_delta = True
                hrrr_pkg_bytes = hrrr_p_bytes
        hrrr_pkg_file = out_dir / f'hrrr_conus_t{idx:02d}.mzwx'
        hrrr_pkg_file.write_bytes(hrrr_pkg_bytes)
        if not hrrr_use_delta:
            hrrr_key_state = hrrr_enc_state
            hrrr_key_idx = idx

        # --- 3) LOD-Consistent Global Pyramid Parent (HRRR physically downsampled & feathered into global 0.25 deg) ---
        pyr_l0, pyr_l1 = _fuse_region_into_global_pyramid(
            gfs_l0,
            gfs_l1,
            hrrr_l0,
            hrrr_l1,
            hrrr_region,  # type: ignore[arg-type]
            feather_deg=1.5,
            precip_max_mm_hr=precip_max,
            lwp_max_kg_m2=lwp_max,
        )
        pyr_i_bytes, pyr_enc_state = ggcs.encode_mzwx_v1(
            pyr_l0, pyr_l1, quant_bits=quant_bits, predictor='auto', deflate=True, delta_base=None
        )
        pyr_use_delta = False
        pyr_pkg_bytes = pyr_i_bytes
        if delta_gop > 1 and (idx % delta_gop) != 0 and pyr_key_state is not None:
            pyr_p_bytes, _ = ggcs.encode_mzwx_v1(
                pyr_l0,
                pyr_l1,
                quant_bits=quant_bits,
                predictor='auto',
                deflate=True,
                delta_base=pyr_key_state,  # type: ignore[arg-type]
            )
            if len(pyr_p_bytes) <= int(len(pyr_i_bytes) * 0.95):
                pyr_use_delta = True
                pyr_pkg_bytes = pyr_p_bytes
        pyr_pkg_file = out_dir / f'gfs_pyramid_t{idx:02d}.mzwx'
        pyr_pkg_file.write_bytes(pyr_pkg_bytes)
        if not pyr_use_delta:
            pyr_key_state = pyr_enc_state
            pyr_key_idx = idx

        pyr_preview_name: str | None = None
        if preview_size is not None and idx == 0:
            pw, ph = preview_size
            pprev_u8 = np.asarray(
                Image.fromarray(pyr_l0, mode='RGBA').resize((pw, ph), Image.Resampling.BOX),
                dtype=np.uint8,
            )
            pprev_bytes, _ = ggcs.encode_mzwx_v1(pprev_u8, None, quant_bits=quant_bits, predictor='avg', deflate=True)
            pprev_file = out_dir / f'gfs_pyramid_t{idx:02d}_preview.mzwx'
            pprev_file.write_bytes(pprev_bytes)
            pyr_preview_name = pprev_file.name

        reg_entry: dict[str, object] = {
            'id': 'noaa-hrrr-conus-2p5km',
            'boundsDeg': [float(x) for x in hrrr_region],
            'featherDeg': 1.5,
            'priority': 20,
            'width': int(hrrr_l0.shape[1]),
            'height': int(hrrr_l0.shape[0]),
            'resolutionKm': 2.5,
            'package': hrrr_pkg_file.name,
        }
        if hrrr_use_delta and hrrr_key_idx is not None:
            reg_entry['deltaBase'] = hrrr_key_idx

        frame_entry: dict[str, object] = {
            'timeIso': time_iso,
            'resolutionKm': 25.0,
            'package': pyr_pkg_file.name,
            'regions': [reg_entry],
        }
        if pyr_use_delta and pyr_key_idx is not None:
            frame_entry['deltaBase'] = pyr_key_idx
        if pyr_preview_name is not None:
            frame_entry['preview'] = pyr_preview_name
        manifest_frames.append(frame_entry)

        gfs_only_entry: dict[str, object] = {
            'timeIso': time_iso,
            'resolutionKm': 25.0,
            'package': gfs_pkg_file.name,
        }
        if gfs_use_delta and gfs_key_idx is not None:
            gfs_only_entry['deltaBase'] = gfs_key_idx
        if raw_preview_name is not None:
            gfs_only_entry['preview'] = raw_preview_name
        gfs_only_frames.append(gfs_only_entry)

        if not args.skip_benchmark:
            gfs_png, gfs_webp = _measure_encoded_bytes(pyr_l0, pyr_l1)
            hrrr_png, hrrr_webp = _measure_encoded_bytes(hrrr_l0, hrrr_l1)
            bench_rows.append(
                {
                    'frame': idx,
                    'timeIso': time_iso,
                    'kind': 'GFS_0p25',
                    'frameType': 'P-delta' if pyr_use_delta else 'I-key',
                    'rawBytes': pyr_l0.nbytes + pyr_l1.nbytes,
                    'pngBytes': gfs_png,
                    'webpBytes': gfs_webp,
                    'mzwxBytes': len(pyr_pkg_bytes),
                }
            )
            bench_rows.append(
                {
                    'frame': idx,
                    'timeIso': time_iso,
                    'kind': 'HRRR_2p5km',
                    'frameType': 'P-delta' if hrrr_use_delta else 'I-key',
                    'rawBytes': hrrr_l0.nbytes + hrrr_l1.nbytes,
                    'pngBytes': hrrr_png,
                    'webpBytes': hrrr_webp,
                    'mzwxBytes': len(hrrr_pkg_bytes),
                }
            )

    manifest_path = out_dir / 'manifest.json'
    gfs_only_manifest = out_dir / 'manifest_gfs_only.json'
    source_label = f'NOAA GFS 0.25 deg + HRRR 2.5 km CONUS ({iso_list[0]} .. {iso_list[-1]})'
    ggcs.write_manifest(
        manifest_path=manifest_path,
        source_kind='real-nwp',
        source_label=source_label,
        seed=None,
        width=global_size[0],
        height=global_size[1],
        layer1_scale=layer1_scale,
        frames=manifest_frames,  # type: ignore[arg-type]
        schema_version=ggcs.SCHEMA_VERSION_V2,
    )
    ggcs.write_manifest(
        manifest_path=gfs_only_manifest,
        source_kind='real-nwp',
        source_label=f'NOAA GFS 0.25 deg Global Only ({iso_list[0]} .. {iso_list[-1]})',
        seed=None,
        width=global_size[0],
        height=global_size[1],
        layer1_scale=layer1_scale,
        frames=gfs_only_frames,  # type: ignore[arg-type]
        schema_version=ggcs.SCHEMA_VERSION_V2,
    )

    hotspots: list[dict[str, float]] = []
    if hrrr_frame0_l0 is not None and hrrr_frame0_l1 is not None:
        hotspots = _find_best_storm_hotspots(hrrr_frame0_l0, hrrr_frame0_l1, hrrr_region, top_k=5)  # type: ignore[arg-type]

    summary = {
        'generatedAtUtc': _fmt_iso_utc(datetime.now(timezone.utc)),
        'quantPreset': args.quant,
        'deltaGop': delta_gop,
        'times': iso_list,
        'hrrrRegionDeg': list(hrrr_region),
        'benchmark': bench_rows,
        'hotspotsFrame0': hotspots,
    }
    (out_dir / 'package_report.json').write_text(json.dumps(summary, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')

    print('\n=== Network Compression Benchmark (L0 + L1 combined) ===')
    print(f'{"Dataset":11s} {"Frame":6s} {"Type":8s} {"Raw MB":>8s} {"PNG MB":>8s} {"WebP MB":>8s} {"MZWX MB":>8s} {"vs PNG":>8s}')
    tot_raw = tot_png = tot_webp = tot_mzwx = 0
    for row in bench_rows:
        r_b = int(row['rawBytes'])
        p_b = int(row['pngBytes'])
        w_b = int(row['webpBytes'])
        m_b = int(row['mzwxBytes'])
        tot_raw += r_b
        tot_png += p_b
        tot_webp += w_b
        tot_mzwx += m_b
        pct = (1.0 - m_b / max(1, p_b)) * 100.0
        print(
            f'{str(row["kind"]):11s} t{int(row["frame"]):02d}    {str(row["frameType"]):8s} '
            f'{r_b / 1048576:8.2f} {p_b / 1048576:8.2f} {w_b / 1048576:8.2f} {m_b / 1048576:8.2f} {-pct:+7.1f}%'
        )
    if tot_png > 0:
        pct_tot = (1.0 - tot_mzwx / tot_png) * 100.0
        print('-' * 76)
        print(
            f'{"TOTAL":11s} {len(iso_list):2d}x2   {"GOP=" + str(delta_gop):8s} '
            f'{tot_raw / 1048576:8.2f} {tot_png / 1048576:8.2f} {tot_webp / 1048576:8.2f} '
            f'{tot_mzwx / 1048576:8.2f} {-pct_tot:+7.1f}%'
        )
    print(f'\nWrote manifests:\n  - {manifest_path}\n  - {gfs_only_manifest}')
    if hotspots:
        print('\nTop active HRRR 2.5 km storm/frontal hotspots (Frame 0):')
        for idx_h, hs in enumerate(hotspots):
            print(
                f'  #{idx_h + 1}: lon={hs["lonDeg"]:7.3f}, lat={hs["latDeg"]:6.3f} | '
                f'CL={hs["cl"]:.2f} CM={hs["cm"]:.2f} CH={hs["ch"]:.2f} '
                f'conv={hs["conv"]:.2f} pr={hs["precipNorm"]:.2f} lwp={hs["lwpNorm"]:.2f}'
            )
    print(f'\nDone in {time.perf_counter() - t_start:.1f}s', flush=True)


if __name__ == '__main__':
    main()
