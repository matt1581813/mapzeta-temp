//! Native integration tests exercise the exported ABI and its real allocator.

use mapzeta_rigid_body_wasm::abi::{
    AWAKE, B_IS_STATIC, CCD, DIRTY, DYNAMIC, HAS_VALID_POINT, IS_FORCE, SLEEPING,
    SLOT_MASK, START_SLEEPING, STATIC_SLOT, WAKE_UP,
};
use mapzeta_rigid_body_wasm::*;
use std::mem::{align_of, offset_of, size_of};
use std::ptr;

const DT: f32 = 1.0 / 120.0;

struct Buffer<T> {
    ptr: *mut T,
    count: u32,
    bytes: u32,
    align: u32,
}

impl<T: Copy> Buffer<T> {
    fn from_slice(values: &[T]) -> Self {
        let count = u32::try_from(values.len()).unwrap();
        let bytes = u32::try_from(std::mem::size_of_val(values)).unwrap();
        let align = align_of::<T>() as u32;
        let ptr = rb_alloc(bytes, align).cast::<T>();
        assert!(!ptr.is_null());
        // SAFETY: The allocation is fresh, disjoint and sized for all values.
        unsafe { ptr.copy_from_nonoverlapping(values.as_ptr(), values.len()) };
        Self { ptr, count, bytes, align }
    }

    fn read(&self, index: usize) -> T {
        assert!(index < self.count as usize);
        // SAFETY: The buffer holds initialized Copy records and is still live.
        unsafe { self.ptr.add(index).read() }
    }
}

impl<T> Drop for Buffer<T> {
    fn drop(&mut self) {
        rb_free(self.ptr.cast(), self.bytes, self.align);
    }
}

struct TestWorld(u32);

impl TestWorld {
    fn new(gravity_z: f32) -> Self {
        let id = rb_world_create(0.0, 0.0, gravity_z, DT);
        assert_ne!(id, 0);
        Self(id)
    }

    fn ground(&self, restitution: f32) {
        assert_eq!(rb_static_set_ground(self.0, 0.0, 0.0, 1.0, 0.0, restitution, 0.7), 1);
    }

    fn add(&self, bodies: &[RbBodyDesc]) -> u32 {
        let input = Buffer::from_slice(bodies);
        rb_body_add_batch(self.0, input.ptr, input.count, ptr::null(), 0)
    }

    fn impulses(&self, inputs: &[RbImpulseIn]) -> u32 {
        let buffer = Buffer::from_slice(inputs);
        rb_apply_impulse_batch(self.0, buffer.ptr, buffer.count)
    }

    fn pose(&self) -> RbPoseOut {
        let output = Buffer::from_slice(&[RbPoseOut::default()]);
        assert_eq!(rb_export_poses(self.0, output.ptr, 1, 0), 1);
        output.read(0)
    }
}

impl Drop for TestWorld {
    fn drop(&mut self) {
        rb_world_destroy(self.0);
    }
}

fn dynamic_box(slot: u32, pos: [f32; 3]) -> RbBodyDesc {
    RbBodyDesc {
        slot,
        flags: DYNAMIC | CCD,
        mass: 1.0,
        friction: 0.7,
        pos,
        quat: [0.0, 0.0, 0.0, 1.0],
        half_extents: [0.5; 3],
        ..Default::default()
    }
}

#[test]
fn version_layout_and_offsets_match_the_wire_contract() {
    assert_eq!(rb_abi_version(), 1);
    assert_eq!((size_of::<RbBodyDesc>(), align_of::<RbBodyDesc>()), (112, 16));
    assert_eq!(offset_of!(RbBodyDesc, slot), 0);
    assert_eq!(offset_of!(RbBodyDesc, flags), 4);
    assert_eq!(offset_of!(RbBodyDesc, shape_kind), 8);
    assert_eq!(offset_of!(RbBodyDesc, hull_vert_offset), 12);
    assert_eq!(offset_of!(RbBodyDesc, hull_vert_count), 16);
    assert_eq!(offset_of!(RbBodyDesc, mass), 20);
    assert_eq!(offset_of!(RbBodyDesc, restitution), 24);
    assert_eq!(offset_of!(RbBodyDesc, friction), 28);
    assert_eq!(offset_of!(RbBodyDesc, pos), 32);
    assert_eq!(offset_of!(RbBodyDesc, linear_damping), 44);
    assert_eq!(offset_of!(RbBodyDesc, quat), 48);
    assert_eq!(offset_of!(RbBodyDesc, lin_vel), 64);
    assert_eq!(offset_of!(RbBodyDesc, angular_damping), 76);
    assert_eq!(offset_of!(RbBodyDesc, ang_vel), 80);
    assert_eq!(offset_of!(RbBodyDesc, collision_groups), 92);
    assert_eq!(offset_of!(RbBodyDesc, half_extents), 96);
    assert_eq!(offset_of!(RbBodyDesc, reserved), 108);
    assert_eq!((size_of::<RbPoseOut>(), align_of::<RbPoseOut>()), (32, 4));
    assert_eq!(offset_of!(RbPoseOut, pos), 0);
    assert_eq!(offset_of!(RbPoseOut, slot_and_state), 12);
    assert_eq!(offset_of!(RbPoseOut, quat), 16);
    assert_eq!((size_of::<RbImpactOut>(), align_of::<RbImpactOut>()), (32, 4));
    assert_eq!(offset_of!(RbImpactOut, slot_a), 0);
    assert_eq!(offset_of!(RbImpactOut, slot_b), 4);
    assert_eq!(offset_of!(RbImpactOut, impulse), 8);
    assert_eq!(offset_of!(RbImpactOut, closing_speed), 12);
    assert_eq!(offset_of!(RbImpactOut, point), 16);
    assert_eq!(offset_of!(RbImpactOut, flags), 28);
    assert_eq!((size_of::<RbImpulseIn>(), align_of::<RbImpulseIn>()), (32, 4));
    assert_eq!(offset_of!(RbImpulseIn, slot), 0);
    assert_eq!(offset_of!(RbImpulseIn, flags), 4);
    assert_eq!(offset_of!(RbImpulseIn, linear), 8);
    assert_eq!(offset_of!(RbImpulseIn, angular), 20);
}

#[test]
fn free_fall_bounce_sleep_and_final_dirty_pose() {
    let world = TestWorld::new(-9.81);
    world.ground(0.55);
    let mut body = dynamic_box(17, [0.0, 0.0, 4.0]);
    body.restitution = 0.55;
    body.angular_damping = 0.5;
    assert_eq!(world.add(&[body]), 1);
    let poses = Buffer::from_slice(&[RbPoseOut::default()]);
    let impacts = Buffer::from_slice(&[RbImpactOut::default(); 4]);
    let mut saw_landing = false;
    let mut saw_bounce = false;
    let mut saw_static_impact = false;
    let mut asleep = false;
    for tick in 1..=3600 {
        let awake = rb_step_fixed(world.0, 1);
        assert_eq!(rb_export_poses(world.0, poses.ptr, 1, 0), 1);
        let pose = poses.read(0);
        assert_eq!(pose.slot_and_state & SLOT_MASK, 17);
        assert!(pose.pos[2].is_finite() && pose.pos[2] > 0.35);
        if tick == 30 {
            assert!(pose.pos[2] < 3.9 && pose.pos[2] > 3.4);
        }
        if pose.pos[2] < 0.6 {
            saw_landing = true;
        }
        if saw_landing && pose.pos[2] > 0.9 {
            saw_bounce = true;
        }
        if rb_export_impacts(world.0, impacts.ptr, impacts.count) > 0 {
            let impact = impacts.read(0);
            assert_eq!((impact.slot_a, impact.slot_b), (17, STATIC_SLOT));
            assert_eq!(impact.flags & (B_IS_STATIC | HAS_VALID_POINT), 3);
            assert!(impact.impulse > 0.0 && impact.closing_speed > 0.0);
            assert!(impact.point.iter().all(|x| x.is_finite()));
            saw_static_impact = true;
        }
        if awake == 0 {
            assert_eq!(rb_export_poses(world.0, poses.ptr, 1, 1), 1);
            let state = poses.read(0).slot_and_state >> 24;
            assert_eq!(state & (SLEEPING | DIRTY | AWAKE), SLEEPING | DIRTY);
            assert!((pose.pos[2] - 0.5).abs() < 0.04);
            asleep = true;
            break;
        }
    }
    assert!(saw_landing && saw_bounce && saw_static_impact && asleep);
    let tick = rb_world_tick(world.0);
    for _ in 0..30 {
        assert_eq!(rb_step_fixed(world.0, 1), 0);
        assert_eq!(rb_export_impacts(world.0, impacts.ptr, impacts.count), 0);
        assert_eq!(rb_export_poses(world.0, poses.ptr, 1, 1), 0);
    }
    assert_eq!(rb_world_tick(world.0), tick);
    assert_eq!(rb_world_body_count(world.0), 1);
}

#[test]
fn fast_dynamic_collision_is_canonical_filtered_and_aggregated() {
    let world = TestWorld::new(0.0);
    assert_eq!(rb_world_set_impact_thresholds(world.0, 0.1, 1.0), 1);
    let mut left = dynamic_box(91, [-2.0, 0.0, 0.0]);
    let mut right = dynamic_box(3, [2.0, 0.0, 0.0]);
    left.lin_vel[0] = 24.0;
    right.lin_vel[0] = -24.0;
    left.restitution = 0.8;
    right.restitution = 0.8;
    assert_eq!(world.add(&[left, right]), 2);
    assert_eq!(rb_step_fixed(world.0, 16), 2);
    let output = Buffer::from_slice(&[RbImpactOut::default(); 8]);
    assert_eq!(rb_export_impacts(world.0, output.ptr, output.count), 1);
    let impact = output.read(0);
    assert_eq!((impact.slot_a, impact.slot_b), (3, 91));
    assert!(impact.impulse > 1.0);
    assert!(impact.closing_speed > 40.0);
    assert_eq!(impact.flags & B_IS_STATIC, 0);
    assert_ne!(impact.flags & HAS_VALID_POINT, 0);
    assert!(impact.point[0].abs() < 0.25);
    assert_eq!(rb_export_impacts(world.0, output.ptr, 1), 1);
    assert_eq!(output.read(0), impact);
    rb_step_fixed(world.0, 1);
    assert_eq!(rb_export_impacts(world.0, output.ptr, output.count), 0);

    assert_eq!(rb_world_reset(world.0), 1);
    assert_eq!(rb_world_set_impact_thresholds(world.0, 0.01, 100.0), 1);
    assert_eq!(world.add(&[left, right]), 2);
    rb_step_fixed(world.0, 16);
    assert_eq!(rb_export_impacts(world.0, output.ptr, output.count), 0);
    assert_eq!(rb_world_reset(world.0), 1);
    assert_eq!(rb_world_set_impact_thresholds(world.0, 10_000.0, 0.01), 1);
    assert_eq!(world.add(&[left, right]), 2);
    rb_step_fixed(world.0, 16);
    assert_eq!(rb_export_impacts(world.0, output.ptr, output.count), 0);
}

#[test]
fn static_pressure_is_filtered_even_while_the_solver_runs() {
    let world = TestWorld::new(-9.81);
    world.ground(0.0);
    assert_eq!(rb_world_set_impact_thresholds(world.0, 0.001, 0.3), 1);
    assert_eq!(world.add(&[dynamic_box(1, [0.0, 0.0, 0.5])]), 1);
    let output = Buffer::from_slice(&[RbImpactOut::default(); 4]);
    for _ in 0..120 {
        rb_step_fixed(world.0, 1);
    }
    for _ in 0..30 {
        assert_eq!(world.impulses(&[RbImpulseIn {
            slot: 1,
            flags: WAKE_UP,
            ..Default::default()
        }]), 1);
        assert_eq!(rb_step_fixed(world.0, 1), 1);
        assert_eq!(rb_export_impacts(world.0, output.ptr, output.count), 0);
    }
    assert!((world.pose().pos[2] - 0.5).abs() < 0.04);
}

#[test]
fn trimesh_supports_ccd_body_and_removal_allows_free_fall() {
    let world = TestWorld::new(-9.81);
    let vertices = Buffer::from_slice(&[
        -20.0_f32, -20.0, 0.0, 20.0, -20.0, 0.0,
        20.0, 20.0, 0.0, -20.0, 20.0, 0.0,
    ]);
    let indices = Buffer::from_slice(&[0_u32, 1, 2, 0, 2, 3]);
    let add_floor = || rb_static_add_trimesh(
        world.0, 42, vertices.ptr, 4, indices.ptr, 6, 0.0, 0.8,
    );
    assert_eq!(add_floor(), 1);
    assert_eq!(add_floor(), 1);
    let bad = Buffer::from_slice(&[0_u32, 1, 4]);
    assert_eq!(rb_static_add_trimesh(world.0, 42, vertices.ptr, 4, bad.ptr, 3, 0.0, 0.8), 0);
    assert_eq!(rb_static_add_trimesh(world.0, 42, vertices.ptr, 4, indices.ptr, 5, 0.0, 0.8), 0);
    let mut body = dynamic_box(9, [3.0, -2.0, 3.0]);
    body.lin_vel[2] = -15.0;
    assert_eq!(world.add(&[body]), 1);
    let mut slept = false;
    for _ in 0..1800 {
        let awake = rb_step_fixed(world.0, 1);
        assert!(world.pose().pos[2] > 0.3);
        if awake == 0 {
            slept = true;
            break;
        }
    }
    assert!(slept);
    assert!((world.pose().pos[2] - 0.5).abs() < 0.05);
    assert_eq!(rb_static_remove(world.0, 42), 1);
    assert_eq!(rb_static_remove(world.0, 42), 0);
    assert_eq!(world.impulses(&[RbImpulseIn {
        slot: 9,
        flags: WAKE_UP,
        linear: [0.0, 0.0, -0.1],
        ..Default::default()
    }]), 1);
    for _ in 0..8 {
        assert_eq!(rb_step_fixed(world.0, 16), 1);
    }
    assert!(world.pose().pos[2] < -2.0);
}

#[test]
fn hull_offsets_short_hull_fallback_and_invalid_ranges() {
    let world = TestWorld::new(-9.81);
    world.ground(0.0);
    let vertices = Buffer::from_slice(&[
        100.0_f32, 100.0, 100.0,
        -0.5, -0.5, -0.5, 0.5, -0.5, -0.5,
        0.0, 0.5, -0.5, 0.0, 0.0, 0.5,
    ]);
    let mut hull = dynamic_box(8, [-3.0, 0.0, 3.0]);
    hull.shape_kind = 1;
    hull.hull_vert_offset = 1;
    hull.hull_vert_count = 4;
    let mut short = dynamic_box(2, [3.0, 0.0, 3.0]);
    short.shape_kind = 1;
    short.hull_vert_count = 3;
    short.half_extents[2] = 0.75;
    let mut bad = hull;
    bad.slot = 12;
    bad.hull_vert_offset = u32::MAX;
    let descriptors = Buffer::from_slice(&[hull, short, bad]);
    assert_eq!(rb_body_add_batch(
        world.0, descriptors.ptr, descriptors.count, vertices.ptr, vertices.count,
    ), 2);
    assert_eq!(rb_world_body_count(world.0), 2);
    for _ in 0..90 {
        rb_step_fixed(world.0, 16);
    }
    let output = Buffer::from_slice(&[RbPoseOut::default(); 2]);
    assert_eq!(rb_export_poses(world.0, output.ptr, 2, 0), 2);
    assert_eq!(output.read(0).slot_and_state & SLOT_MASK, 2);
    assert!((output.read(0).pos[2] - 0.75).abs() < 0.05);
    assert_eq!(output.read(1).slot_and_state & SLOT_MASK, 8);
    assert!(output.read(1).pos[2].is_finite() && output.read(1).pos[2] > 0.0);
}

#[test]
fn replacement_remove_reset_destroy_and_independent_worlds() {
    let world = TestWorld::new(-9.81);
    let other = TestWorld::new(0.0);
    assert_ne!(world.0, other.0);
    world.ground(0.0);
    let first = dynamic_box(20, [0.0, 0.0, 4.0]);
    let second = dynamic_box(2, [4.0, 0.0, 4.0]);
    let mut fixed = dynamic_box(5, [10.0, 0.0, 0.0]);
    fixed.flags = 0;
    assert_eq!(world.add(&[first, second, fixed]), 3);
    assert_eq!(rb_world_body_count(world.0), 2);
    assert_eq!(other.add(&[first]), 1);
    assert_eq!(rb_world_body_count(other.0), 1);
    let output = Buffer::from_slice(&[RbPoseOut::default(); 3]);
    assert_eq!(rb_export_poses(world.0, output.ptr, 2, 0), 2);
    assert_eq!(output.read(0).slot_and_state & SLOT_MASK, 2);
    assert_eq!(output.read(1).slot_and_state & SLOT_MASK, 5);
    let mut replacement = first;
    replacement.pos = [7.0, 8.0, 9.0];
    assert_eq!(world.add(&[replacement]), 1);
    assert_eq!(rb_world_body_count(world.0), 2);
    assert_eq!(rb_export_poses(world.0, output.ptr, 3, 0), 3);
    assert_eq!(output.read(2).pos, replacement.pos);
    let remove = Buffer::from_slice(&[20_u32, 20, 2, 777]);
    assert_eq!(rb_body_remove_batch(world.0, remove.ptr, remove.count), 2);
    assert_eq!(rb_world_body_count(world.0), 0);
    assert_eq!(world.add(&[first]), 1);
    assert_eq!(rb_step_fixed(world.0, 999), 1);
    assert_eq!(rb_world_tick(world.0), 16);
    assert_eq!(rb_step_fixed(world.0, 0), 1);
    assert_eq!(rb_world_tick(world.0), 16);
    assert_eq!(rb_world_reset(world.0), 1);
    assert_eq!(rb_world_tick(world.0), 0);
    assert_eq!(rb_world_body_count(world.0), 0);
    assert_eq!(rb_export_poses(world.0, output.ptr, output.count, 0), 0);
    assert_eq!(world.add(&[first]), 1);
    for _ in 0..10 {
        rb_step_fixed(world.0, 16);
    }
    assert!(world.pose().pos[2] < 0.0);
    assert_eq!(other.pose().pos, first.pos);
    assert_eq!(rb_world_destroy(world.0), 1);
    assert_eq!(rb_world_destroy(world.0), 0);
    assert_eq!(rb_world_reset(world.0), 0);
    assert_eq!(rb_step_fixed(world.0, 1), 0);
    assert_eq!(rb_world_body_count(other.0), 1);
}

#[test]
fn sleeping_wake_force_and_angular_impulse_use_real_mass() {
    let world = TestWorld::new(0.0);
    let mut body = dynamic_box(SLOT_MASK, [0.0; 3]);
    body.flags |= START_SLEEPING;
    body.mass = 2.0;
    body.quat = [0.0; 4];
    assert_eq!(world.add(&[body]), 1);
    assert_eq!(rb_step_fixed(world.0, 16), 0);
    assert_eq!(rb_world_tick(world.0), 0);
    assert_eq!(world.pose().quat, [0.0, 0.0, 0.0, 1.0]);
    assert_eq!(world.pose().slot_and_state >> 24, SLEEPING);
    let impulse = RbImpulseIn {
        slot: SLOT_MASK,
        flags: WAKE_UP | IS_FORCE,
        linear: [240.0, 0.0, 0.0],
        angular: [0.0, 0.0, 12.0],
    };
    assert_eq!(world.impulses(&[impulse]), 1);
    assert_eq!(rb_step_fixed(world.0, 12), 1);
    let pose = world.pose();
    // 240 N for 1/120 s on 2 kg gives 1 m/s for the next 0.1 s.
    assert!((pose.pos[0] - 0.1).abs() < 0.002);
    assert!(pose.quat[2].abs() > 0.001);
    assert_eq!(pose.slot_and_state & SLOT_MASK, SLOT_MASK);
    assert_ne!((pose.slot_and_state >> 24) & AWAKE, 0);
    assert_eq!(world.impulses(&[RbImpulseIn {
        slot: SLOT_MASK,
        flags: WAKE_UP,
        linear: [-2.0, 0.0, 0.0],
        ..Default::default()
    }]), 1);
    rb_step_fixed(world.0, 12);
    assert!((world.pose().pos[0] - pose.pos[0]).abs() < 0.002);
}

#[test]
fn invalid_numbers_and_descriptors_do_not_replace_live_objects() {
    assert_eq!(rb_world_create(f32::NAN, 0.0, 0.0, DT), 0);
    assert_eq!(rb_world_create(0.0, 0.0, 0.0, 0.0), 0);
    assert_eq!(rb_world_create(0.0, 0.0, 0.0, -DT), 0);
    assert_eq!(rb_world_create(0.0, 0.0, 0.0, f32::INFINITY), 0);
    let world = TestWorld::new(0.0);
    assert_eq!(rb_world_set_impact_thresholds(world.0, -1.0, 0.0), 0);
    assert_eq!(rb_world_set_impact_thresholds(world.0, 0.0, f32::NAN), 0);
    assert_eq!(rb_static_set_ground(world.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.5), 0);
    assert_eq!(rb_static_set_ground(world.0, 0.0, 0.0, 1.0, f32::NAN, 0.0, 0.5), 0);
    let mut body = dynamic_box(1, [1.0, 2.0, 3.0]);
    body.quat = [0.0, 0.0, 0.0, 1.001];
    assert_eq!(world.add(&[body]), 1);
    let mut invalid = body;
    invalid.pos[0] = f32::NAN;
    let mut reserved = body;
    reserved.reserved = 1;
    let mut invalid_slot = body;
    invalid_slot.slot = SLOT_MASK + 1;
    let mut invalid_shape = body;
    invalid_shape.shape_kind = 99;
    assert_eq!(world.add(&[invalid, reserved, invalid_slot, invalid_shape]), 0);
    assert_eq!(world.pose().pos, body.pos);
    assert!((world.pose().quat[3] - 1.0).abs() < 1.0e-6);
    assert_eq!(world.impulses(&[RbImpulseIn {
        slot: 1,
        linear: [f32::INFINITY, 0.0, 0.0],
        ..Default::default()
    }]), 0);
    assert_eq!(world.impulses(&[RbImpulseIn { slot: 99, ..Default::default() }]), 0);
    assert_eq!(rb_world_body_count(world.0), 1);
}

#[test]
fn allocator_null_alignment_bounds_and_stale_pointer_rejection() {
    let world = TestWorld::new(0.0);
    assert!(rb_alloc(0, 16).is_null());
    for alignment in [0, 1, 2, 3, 6, 12] {
        assert!(rb_alloc(112, alignment).is_null());
    }
    rb_free(ptr::null_mut(), 0, 0);
    rb_free(ptr::null_mut(), 16, 4);
    assert_eq!(rb_body_add_batch(world.0, ptr::null(), 1, ptr::null(), 0), 0);
    assert_eq!(rb_body_remove_batch(world.0, ptr::null(), 1), 0);
    assert_eq!(rb_apply_impulse_batch(world.0, ptr::null(), 1), 0);
    assert_eq!(rb_export_poses(world.0, ptr::null_mut(), 1, 0), 0);
    assert_eq!(rb_export_impacts(world.0, ptr::null_mut(), 1), 0);
    assert_eq!(rb_static_add_trimesh(
        world.0, 1, ptr::null(), 3, ptr::null(), 3, 0.0, 0.0,
    ), 0);
    assert_eq!(rb_static_add_trimesh(
        world.0, 1, ptr::null(), u32::MAX, ptr::null(), 3, 0.0, 0.0,
    ), 0);
    let raw = rb_alloc(128, 16);
    assert!(!raw.is_null());
    assert_eq!(raw as usize % 16, 0);
    let descriptor = raw.wrapping_add(16).cast::<RbBodyDesc>();
    // SAFETY: This aligned 112-byte interior range is inside the allocation.
    unsafe { descriptor.write(dynamic_box(6, [0.0; 3])) };
    assert_eq!(rb_body_add_batch(world.0, descriptor, 1, ptr::null(), 0), 1);
    assert_eq!(rb_body_add_batch(world.0, descriptor, 2, ptr::null(), 0), 0);
    assert_eq!(rb_body_add_batch(world.0, descriptor, u32::MAX, ptr::null(), 0), 0);
    assert_eq!(rb_body_add_batch(
        world.0, raw.wrapping_add(4).cast(), 1, ptr::null(), 0,
    ), 0);
    assert_eq!(rb_body_add_batch(world.0, descriptor, 1, ptr::null(), 12), 0);
    assert_eq!(rb_export_poses(world.0, raw.wrapping_add(1).cast(), 1, 0), 0);
    assert_eq!(rb_export_poses(world.0, raw.wrapping_add(100).cast(), 1, 0), 0);
    assert_eq!(rb_export_poses(world.0, raw.cast(), u32::MAX, 0), 0);
    rb_free(raw, 0, 16);
    rb_free(raw, 127, 16);
    rb_free(raw, 128, 4);
    rb_free(raw.wrapping_add(16), 112, 16);
    assert_eq!(rb_export_poses(world.0, raw.cast(), 1, 0), 1);
    rb_free(raw, 128, 16);
    assert_eq!(rb_export_poses(world.0, raw.cast(), 1, 0), 0);
    rb_free(raw, 128, 16);
    assert_eq!(rb_body_remove_batch(world.0, ptr::dangling::<u32>(), 1), 0);
    assert_eq!(rb_world_body_count(world.0), 1);
}

#[test]
fn nonunit_ground_equation_and_fixed_body_semantics() {
    let world = TestWorld::new(-9.81);
    assert_eq!(rb_static_set_ground(world.0, 0.0, 0.0, 2.0, 4.0, 0.0, 0.7), 1);
    let mut fixed = dynamic_box(7, [10.0, 0.0, 5.0]);
    fixed.flags = 0;
    let falling = dynamic_box(1, [0.0, 0.0, 6.0]);
    assert_eq!(world.add(&[fixed, falling]), 2);
    assert_eq!(rb_world_body_count(world.0), 1);
    assert_eq!(world.impulses(&[RbImpulseIn {
        slot: 7,
        flags: WAKE_UP,
        linear: [0.0, 0.0, 10.0],
        ..Default::default()
    }]), 0);
    for _ in 0..100 {
        rb_step_fixed(world.0, 16);
    }
    let poses = Buffer::from_slice(&[RbPoseOut::default(); 2]);
    assert_eq!(rb_export_poses(world.0, poses.ptr, 2, 0), 2);
    assert!((poses.read(0).pos[2] - 2.5).abs() < 0.05);
    assert_eq!(poses.read(1).pos, fixed.pos);
    assert_eq!(poses.read(1).slot_and_state >> 24, 0);
}
