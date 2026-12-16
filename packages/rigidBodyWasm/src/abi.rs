//! Version 1 linear-memory records and allocation ownership.
//!
//! Buffers belong to the allocating thread. A batch may use an aligned interior
//! range of a live allocation. Native callers follow the same rules as WASM.

use std::alloc::{alloc, dealloc, Layout};
use std::collections::BTreeMap;
use std::mem::{align_of, offset_of, size_of};
use std::ptr::{self, NonNull};
use std::slice;

/// Maximum slot representable in the low 24 bits of a pose.
pub const SLOT_MASK: u32 = 0x00ff_ffff;
/// Static collision partner, including fixed bodies and terrain.
pub const STATIC_SLOT: u32 = u32::MAX;
/// Dynamic body flag.
pub const DYNAMIC: u32 = 1;
/// Continuous collision detection flag.
pub const CCD: u32 = 2;
/// Start the dynamic body asleep.
pub const START_SLEEPING: u32 = 4;
/// Pose state bit for an awake dynamic body, before packing.
pub const AWAKE: u32 = 1;
/// Pose state bit for a sleeping dynamic body, before packing.
pub const SLEEPING: u32 = 2;
/// Pose state bit for a changed pose or activation state, before packing.
pub const DIRTY: u32 = 4;
/// Wake the impulse target, including for a zero impulse.
pub const WAKE_UP: u32 = 1;
/// Interpret linear and angular inputs as one fixed step of force and torque.
pub const IS_FORCE: u32 = 2;
/// Impact partner B is static.
pub const B_IS_STATIC: u32 = 1;
/// Impact point is available in simulation space.
pub const HAS_VALID_POINT: u32 = 2;

/// A 112-byte body descriptor. Positions are local ENU meters and rotations
/// are xyzw quaternions. Hull offsets and counts are measured in vertices.
#[repr(C, align(16))]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct RbBodyDesc {
    pub slot: u32,
    pub flags: u32,
    pub shape_kind: u32,
    pub hull_vert_offset: u32,
    pub hull_vert_count: u32,
    pub mass: f32,
    pub restitution: f32,
    pub friction: f32,
    pub pos: [f32; 3],
    pub linear_damping: f32,
    pub quat: [f32; 4],
    pub lin_vel: [f32; 3],
    pub angular_damping: f32,
    pub ang_vel: [f32; 3],
    /// High 16 bits are memberships, low 16 bits are the filter. Zero means all.
    pub collision_groups: u32,
    pub half_extents: [f32; 3],
    pub reserved: u32,
}

/// A 32-byte pose with a 24-bit slot and eight high state bits.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct RbPoseOut {
    pub pos: [f32; 3],
    pub slot_and_state: u32,
    pub quat: [f32; 4],
}

/// A 32-byte impact record, with impulse in N·s and approach speed in m/s.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct RbImpactOut {
    pub slot_a: u32,
    pub slot_b: u32,
    pub impulse: f32,
    pub closing_speed: f32,
    pub point: [f32; 3],
    pub flags: u32,
}

/// A 32-byte impulse or force applied at the center of mass, plus angular input.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct RbImpulseIn {
    pub slot: u32,
    pub flags: u32,
    pub linear: [f32; 3],
    pub angular: [f32; 3],
}

const _: () = {
    assert!(size_of::<RbBodyDesc>() == 112);
    assert!(align_of::<RbBodyDesc>() == 16);
    assert!(offset_of!(RbBodyDesc, slot) == 0);
    assert!(offset_of!(RbBodyDesc, flags) == 4);
    assert!(offset_of!(RbBodyDesc, shape_kind) == 8);
    assert!(offset_of!(RbBodyDesc, hull_vert_offset) == 12);
    assert!(offset_of!(RbBodyDesc, hull_vert_count) == 16);
    assert!(offset_of!(RbBodyDesc, mass) == 20);
    assert!(offset_of!(RbBodyDesc, restitution) == 24);
    assert!(offset_of!(RbBodyDesc, friction) == 28);
    assert!(offset_of!(RbBodyDesc, pos) == 32);
    assert!(offset_of!(RbBodyDesc, linear_damping) == 44);
    assert!(offset_of!(RbBodyDesc, quat) == 48);
    assert!(offset_of!(RbBodyDesc, lin_vel) == 64);
    assert!(offset_of!(RbBodyDesc, angular_damping) == 76);
    assert!(offset_of!(RbBodyDesc, ang_vel) == 80);
    assert!(offset_of!(RbBodyDesc, collision_groups) == 92);
    assert!(offset_of!(RbBodyDesc, half_extents) == 96);
    assert!(offset_of!(RbBodyDesc, reserved) == 108);

    assert!(size_of::<RbPoseOut>() == 32);
    assert!(align_of::<RbPoseOut>() == 4);
    assert!(offset_of!(RbPoseOut, pos) == 0);
    assert!(offset_of!(RbPoseOut, slot_and_state) == 12);
    assert!(offset_of!(RbPoseOut, quat) == 16);

    assert!(size_of::<RbImpactOut>() == 32);
    assert!(align_of::<RbImpactOut>() == 4);
    assert!(offset_of!(RbImpactOut, slot_a) == 0);
    assert!(offset_of!(RbImpactOut, slot_b) == 4);
    assert!(offset_of!(RbImpactOut, impulse) == 8);
    assert!(offset_of!(RbImpactOut, closing_speed) == 12);
    assert!(offset_of!(RbImpactOut, point) == 16);
    assert!(offset_of!(RbImpactOut, flags) == 28);

    assert!(size_of::<RbImpulseIn>() == 32);
    assert!(align_of::<RbImpulseIn>() == 4);
    assert!(offset_of!(RbImpulseIn, slot) == 0);
    assert!(offset_of!(RbImpulseIn, flags) == 4);
    assert!(offset_of!(RbImpulseIn, linear) == 8);
    assert!(offset_of!(RbImpulseIn, angular) == 20);
};

/// Only plain ABI records without padding, references or invalid bit patterns
/// can be viewed directly in initialized linear memory.
///
/// # Safety
/// Implementors must be nonempty, have no padding, and accept every bit pattern.
pub(crate) unsafe trait Record: Copy {}

// SAFETY: The scalar types accept all bit patterns. The layout assertions above
// account for every byte of each record, including its alignment and tail.
unsafe impl Record for u32 {}
unsafe impl Record for f32 {}
unsafe impl Record for RbBodyDesc {}
unsafe impl Record for RbPoseOut {}
unsafe impl Record for RbImpactOut {}
unsafe impl Record for RbImpulseIn {}

struct Allocation {
    base: NonNull<u8>,
    layout: Layout,
}

impl Drop for Allocation {
    fn drop(&mut self) {
        // SAFETY: This entry exclusively owns the matching successful allocation.
        unsafe { dealloc(self.base.as_ptr(), self.layout) };
    }
}

/// The allocation ledger also distinguishes valid ranges from arbitrary native
/// addresses. Checking WASM memory size alone would admit unrelated Rust data.
#[derive(Default)]
pub(crate) struct Memory {
    allocations: BTreeMap<usize, Allocation>,
}

impl Memory {
    pub(crate) fn allocate(&mut self, bytes: u32, alignment: u32) -> *mut u8 {
        if bytes == 0 || alignment < 4 || !alignment.is_power_of_two() {
            return ptr::null_mut();
        }
        let Ok(layout) = Layout::from_size_align(bytes as usize, alignment as usize) else {
            return ptr::null_mut();
        };
        // SAFETY: Layout is nonempty and validated by Layout::from_size_align.
        let Some(base) = NonNull::new(unsafe { alloc(layout) }) else {
            return ptr::null_mut();
        };
        // SAFETY: The entire allocation is writable and has not been published.
        // Initialized bytes allow callers to leave reserved words zero.
        unsafe { base.as_ptr().write_bytes(0, layout.size()) };
        self.allocations.insert(base.as_ptr() as usize, Allocation { base, layout });
        base.as_ptr()
    }

    pub(crate) fn free(&mut self, address: *mut u8, bytes: u32, alignment: u32) {
        let key = address as usize;
        if let Some(allocation) = self.allocations.get(&key) {
            if allocation.layout.size() == bytes as usize
                && allocation.layout.align() == alignment as usize
            {
                self.allocations.remove(&key);
            }
        }
    }

    fn range<T: Record>(&self, address: *const T, count: u32) -> Option<*mut T> {
        let start = address as usize;
        if start == 0 || !start.is_multiple_of(align_of::<T>()) {
            return None;
        }
        let bytes = (count as usize).checked_mul(size_of::<T>())?;
        let (&base, allocation) = self.allocations.range(..=start).next_back()?;
        let offset = start - base;
        if offset.checked_add(bytes)? > allocation.layout.size() {
            return None;
        }
        // SAFETY: The checked range is contained in this live allocation.
        // Derive the pointer from its owner, preserving allocation provenance.
        Some(unsafe { allocation.base.as_ptr().add(offset).cast::<T>() })
    }

    pub(crate) fn input<T: Record>(&self, address: *const T, count: u32) -> Option<&[T]> {
        if count == 0 {
            return Some(&[]);
        }
        let start = self.range(address, count)?;
        // SAFETY: The range is aligned, initialized and bounded by one allocation.
        // Shared views are tied to this borrow and cannot overlap a mutable view.
        Some(unsafe { slice::from_raw_parts(start, count as usize) })
    }

    pub(crate) fn output<T: Record>(&mut self, address: *mut T, count: u32) -> Option<&mut [T]> {
        if count == 0 {
            return Some(&mut []);
        }
        let start = self.range(address, count)?;
        // SAFETY: The exclusive ledger borrow prevents any concurrent API view.
        // No external access is permitted during a synchronous ABI call.
        Some(unsafe { slice::from_raw_parts_mut(start, count as usize) })
    }
}
