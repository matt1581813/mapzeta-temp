//! MapZeta rigid-body ABI version 1.
//!
//! Each Resource Worker owns its worlds and linear-memory allocations. Calls
//! are synchronous. Allocate all nonempty buffers with `rb_alloc`, initialize
//! inputs before calling, and do not access or free a buffer during a call.
//! The same ownership rule applies to native consumers. Failed operations
//! return zero. Invalid records in a valid batch are skipped individually.
//! No Rust references, allocator metadata or Rapier handles cross this ABI.

pub mod abi;
mod contacts;
mod world;

pub use abi::{RbBodyDesc, RbImpactOut, RbImpulseIn, RbPoseOut};

use abi::Memory;
use contacts::Thresholds;
use rapier3d::na::Vector3;
use std::cell::RefCell;
use std::collections::BTreeMap;
use world::World;

#[derive(Default)]
struct Registry {
    last_id: u32,
    worlds: BTreeMap<u32, World>,
}

thread_local! {
    static WORLDS: RefCell<Registry> = RefCell::new(Registry::default());
    static MEMORY: RefCell<Memory> = RefCell::new(Memory::default());
}

fn with_world(id: u32, operation: impl FnOnce(&mut World) -> u32) -> u32 {
    WORLDS.with(|registry| {
        let mut registry = registry.borrow_mut();
        registry.worlds.get_mut(&id).map_or(0, operation)
    })
}

/// Returns the locked binary protocol version, currently 1.
#[no_mangle]
pub extern "C" fn rb_abi_version() -> u32 {
    1
}

/// Allocates zero-initialized linear memory on this thread. Alignment must be
/// a power of two at least four. Body descriptors require 16-byte alignment.
/// Returns null for zero length, invalid layout or allocator failure.
#[no_mangle]
pub extern "C" fn rb_alloc(byte_len: u32, align: u32) -> *mut u8 {
    MEMORY.with(|memory| memory.borrow_mut().allocate(byte_len, align))
}

/// Releases an allocation using its original base, byte length and alignment.
/// Null, stale, interior and mismatched allocation descriptions are ignored.
#[no_mangle]
pub extern "C" fn rb_free(ptr: *mut u8, byte_len: u32, align: u32) {
    if !ptr.is_null() && byte_len != 0 {
        MEMORY.with(|memory| memory.borrow_mut().free(ptr, byte_len, align));
    }
}

/// Creates a thread-local world with gravity in m/s² and a positive fixed
/// duration in seconds. Returns zero for invalid numbers or exhausted IDs.
#[no_mangle]
pub extern "C" fn rb_world_create(gx: f32, gy: f32, gz: f32, fixed_dt: f32) -> u32 {
    if !gx.is_finite() || !gy.is_finite() || !gz.is_finite()
        || !fixed_dt.is_finite() || fixed_dt <= 0.0 || !fixed_dt.recip().is_finite()
    {
        return 0;
    }
    WORLDS.with(|registry| {
        let mut registry = registry.borrow_mut();
        let Some(id) = registry.last_id.checked_add(1) else {
            return 0;
        };
        registry.last_id = id;
        registry.worlds.insert(id, World::new(Vector3::new(gx, gy, gz), fixed_dt));
        id
    })
}

/// Drops the world and all of its Rapier resources. Returns one if it existed.
#[no_mangle]
pub extern "C" fn rb_world_destroy(world_id: u32) -> u32 {
    WORLDS.with(|registry| u32::from(registry.borrow_mut().worlds.remove(&world_id).is_some()))
}

/// Clears bodies, terrain, solver state, impacts and ticks while preserving
/// gravity, fixed duration and impact thresholds. Returns one on success.
#[no_mangle]
pub extern "C" fn rb_world_reset(world_id: u32) -> u32 {
    with_world(world_id, |world| {
        world.reset();
        1
    })
}

/// Updates world gravity in m/s² for subsequent fixed steps. Returns zero for
/// invalid coordinates or an unknown world ID.
#[no_mangle]
pub extern "C" fn rb_world_set_gravity(world_id: u32, gx: f32, gy: f32, gz: f32) -> u32 {
    with_world(world_id, |world| u32::from(world.set_gravity(Vector3::new(gx, gy, gz))))
}

/// Sets nonnegative impulse (N·s) and approach speed (m/s) thresholds.
/// Both thresholds must be met. Returns zero for invalid parameters.
#[no_mangle]
pub extern "C" fn rb_world_set_impact_thresholds(
    world_id: u32,
    min_impulse: f32,
    min_closing_speed: f32,
) -> u32 {
    if !min_impulse.is_finite() || min_impulse < 0.0
        || !min_closing_speed.is_finite() || min_closing_speed < 0.0
    {
        return 0;
    }
    with_world(world_id, |world| {
        world.contacts.thresholds = Thresholds { min_impulse, min_speed: min_closing_speed };
        1
    })
}

/// Creates or replaces the halfspace n·p <= offset. A zero normal is invalid.
/// Material coefficients are clamped to their physical lower and upper bounds.
#[no_mangle]
pub extern "C" fn rb_static_set_ground(
    world_id: u32,
    nx: f32,
    ny: f32,
    nz: f32,
    offset: f32,
    restitution: f32,
    friction: f32,
) -> u32 {
    with_world(world_id, |world| {
        u32::from(world.set_ground(Vector3::new(nx, ny, nz), offset, restitution, friction))
    })
}

/// Inserts or replaces a keyed static triangle mesh. `vert_count` counts xyz
/// vertices and `index_count` counts individual indices. Invalid input leaves
/// an existing mesh untouched. Input buffers are borrowed only during the call.
#[no_mangle]
pub extern "C" fn rb_static_add_trimesh(
    world_id: u32,
    static_key: u32,
    verts_ptr: *const f32,
    vert_count: u32,
    indices_ptr: *const u32,
    index_count: u32,
    restitution: f32,
    friction: f32,
) -> u32 {
    let Some(floats) = vert_count.checked_mul(3) else {
        return 0;
    };
    MEMORY.with(|memory| {
        let memory = memory.borrow();
        let Some(vertices) = memory.input(verts_ptr, floats) else {
            return 0;
        };
        let Some(indices) = memory.input(indices_ptr, index_count) else {
            return 0;
        };
        with_world(world_id, |world| {
            u32::from(world.add_mesh(static_key, vertices, indices, restitution, friction))
        })
    })
}

/// Removes a keyed static mesh. The separately owned ground is unaffected.
#[no_mangle]
pub extern "C" fn rb_static_remove(world_id: u32, static_key: u32) -> u32 {
    with_world(world_id, |world| u32::from(world.remove_mesh(static_key)))
}

/// Adds valid descriptors in order and returns the number accepted. Repeated
/// slots replace their former body and collider. Hull storage counts f32 values,
/// while descriptor offsets count xyz vertices. Empty hull storage may be null.
#[no_mangle]
pub extern "C" fn rb_body_add_batch(
    world_id: u32,
    desc_ptr: *const RbBodyDesc,
    count: u32,
    hull_verts_ptr: *const f32,
    hull_verts_total_floats: u32,
) -> u32 {
    if !hull_verts_total_floats.is_multiple_of(3) {
        return 0;
    }
    MEMORY.with(|memory| {
        let memory = memory.borrow();
        let Some(descriptors) = memory.input(desc_ptr, count) else {
            return 0;
        };
        let Some(vertices) = memory.input(hull_verts_ptr, hull_verts_total_floats) else {
            return 0;
        };
        with_world(world_id, |world| world.add_bodies(descriptors, vertices))
    })
}

/// Removes existing slots, counting each live body at most once.
#[no_mangle]
pub extern "C" fn rb_body_remove_batch(world_id: u32, slots_ptr: *const u32, count: u32) -> u32 {
    MEMORY.with(|memory| {
        let memory = memory.borrow();
        let Some(slots) = memory.input(slots_ptr, count) else {
            return 0;
        };
        with_world(world_id, |world| {
            slots.iter().filter(|&&slot| world.remove_body(slot)).count() as u32
        })
    })
}

/// Applies center-of-mass impulses and torque impulses synchronously. Force
/// records are multiplied by one fixed duration. Returns the accepted count.
#[no_mangle]
pub extern "C" fn rb_apply_impulse_batch(
    world_id: u32,
    impulses_ptr: *const RbImpulseIn,
    count: u32,
) -> u32 {
    MEMORY.with(|memory| {
        let memory = memory.borrow();
        let Some(inputs) = memory.input(impulses_ptr, count) else {
            return 0;
        };
        with_world(world_id, |world| world.apply_impulses(inputs))
    })
}

/// Runs up to 16 fixed steps, returning the current awake dynamic body count.
/// Each call replaces the impact buffer. Fully sleeping worlds skip the solver.
#[no_mangle]
pub extern "C" fn rb_step_fixed(world_id: u32, sub_steps: u32) -> u32 {
    with_world(world_id, |world| world.step(sub_steps))
}

/// Returns the number of fixed steps actually simulated, modulo 2^32.
#[no_mangle]
pub extern "C" fn rb_world_tick(world_id: u32) -> u32 {
    with_world(world_id, |world| world.tick)
}

/// Returns the number of live dynamic bodies, including sleeping bodies.
#[no_mangle]
pub extern "C" fn rb_world_body_count(world_id: u32) -> u32 {
    with_world(world_id, |world| world.dynamic_count)
}

/// Writes at most `max_count` poses in ascending slot order. A nonzero filter
/// selects awake or dirty entries, including the final transition to sleep.
/// Reading poses does not consume them. Returns the number written.
#[no_mangle]
pub extern "C" fn rb_export_poses(
    world_id: u32,
    out_ptr: *mut RbPoseOut,
    max_count: u32,
    only_awake_or_dirty: u32,
) -> u32 {
    MEMORY.with(|memory| {
        let mut memory = memory.borrow_mut();
        let Some(output) = memory.output(out_ptr, max_count) else {
            return 0;
        };
        with_world(world_id, |world| world.export_poses(output, only_awake_or_dirty != 0))
    })
}

/// Writes at most `max_count` canonical impact pairs from the last step call.
/// Results are ordered by (slot_a, slot_b) and remain available until stepping.
#[no_mangle]
pub extern "C" fn rb_export_impacts(
    world_id: u32,
    out_ptr: *mut RbImpactOut,
    max_count: u32,
) -> u32 {
    MEMORY.with(|memory| {
        let mut memory = memory.borrow_mut();
        let Some(output) = memory.output(out_ptr, max_count) else {
            return 0;
        };
        with_world(world_id, |world| world.contacts.export(output))
    })
}
