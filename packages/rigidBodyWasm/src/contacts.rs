//! Contact sampling uses pre-solve motion and post-solve normal impulses.
//! Rapier refreshes contact geometry after advancing positions. The force event
//! preserves the solved pair when a bounce separates it during that refresh.

use crate::abi::{RbImpactOut, B_IS_STATIC, HAS_VALID_POINT, STATIC_SLOT};
use crate::world::BodyEntry;
use rapier3d::na::{Point3, Vector3};
use rapier3d::prelude::*;
use std::collections::BTreeMap;
use std::sync::Mutex;

#[derive(Clone, Copy, Default)]
pub(crate) struct Motion {
    center: Point3<f32>,
    linear: Vector3<f32>,
    angular: Vector3<f32>,
}

impl Motion {
    pub(crate) fn capture(body: &RigidBody) -> Self {
        Self {
            center: *body.center_of_mass(),
            linear: *body.linvel(),
            angular: *body.angvel(),
        }
    }

    fn at(&self, point: &Point3<f32>) -> Vector3<f32> {
        self.linear + self.angular.cross(&(point - self.center))
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Thresholds {
    pub(crate) min_impulse: f32,
    pub(crate) min_speed: f32,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self { min_impulse: 0.01, min_speed: 0.25 }
    }
}

// Collider indices remain unique until the next user mutation between steps.
// Distinguishing them here prevents separate terrain colliders sharing the
// static sentinel from being mistaken for duplicate callback observations.
type ColliderPairKey = (u32, u32);

fn collider_key(pair: &ContactPair) -> ColliderPairKey {
    let a = pair.collider1.into_raw_parts().0;
    let b = pair.collider2.into_raw_parts().0;
    (a.min(b), a.max(b))
}

struct Sample {
    key: ColliderPairKey,
    impact: RbImpactOut,
}

/// Rapier requires a Sync event receiver even with its parallel feature off.
/// Only qualifying approach contacts enter this reusable scratch vector.
pub(crate) struct Events<'a> {
    slots: &'a BTreeMap<u32, BodyEntry>,
    min_speed: f32,
    solved: &'a Mutex<Vec<Sample>>,
}

impl Events<'_> {
    fn motion(&self, collider: &Collider) -> (u32, Motion) {
        // Dynamic colliders encode slot + 1. All static colliders retain zero.
        if collider.user_data == 0 {
            return (STATIC_SLOT, Motion::default());
        }
        let slot = (collider.user_data - 1) as u32;
        let motion = self.slots.get(&slot).map_or_else(Motion::default, |entry| entry.motion);
        (slot, motion)
    }
}

impl EventHandler for Events<'_> {
    fn handle_collision_event(
        &self,
        _: &RigidBodySet,
        _: &ColliderSet,
        _: CollisionEvent,
        _: Option<&ContactPair>,
    ) {
    }

    fn handle_contact_force_event(
        &self,
        _: f32,
        _: &RigidBodySet,
        colliders: &ColliderSet,
        pair: &ContactPair,
        _: f32,
    ) {
        let (a, motion_a) = self.motion(&colliders[pair.collider1]);
        let (b, motion_b) = self.motion(&colliders[pair.collider2]);
        let mut speed = 0.0_f32;
        let mut point = [0.0; 3];

        for manifold in &pair.manifolds {
            if !manifold.points.iter().any(|contact| contact.data.impulse > 0.0) {
                continue;
            }
            // The normal points from collider 1 toward collider 2. Include the
            // angular velocity at the contact, not just the COM velocity.
            for contact in &manifold.data.solver_contacts {
                let relative = motion_a.at(&contact.point) - motion_b.at(&contact.point);
                let approach = relative.dot(&manifold.data.normal);
                if approach > speed {
                    speed = approach;
                    point = [contact.point.x, contact.point.y, contact.point.z];
                }
            }
        }
        if speed <= 0.0 || speed < self.min_speed {
            return;
        }
        let slot_b = a.max(b);
        let impact = RbImpactOut {
            slot_a: a.min(b),
            slot_b,
            impulse: pair.total_impulse_magnitude(),
            closing_speed: speed,
            point,
            flags: HAS_VALID_POINT | if slot_b == STATIC_SLOT { B_IS_STATIC } else { 0 },
        };
        let mut solved = self.solved.lock().unwrap_or_else(|error| error.into_inner());
        solved.push(Sample { key: collider_key(pair), impact });
    }
}

#[derive(Default)]
pub(crate) struct Contacts {
    pub(crate) thresholds: Thresholds,
    solved: Mutex<Vec<Sample>>,
    impacts: BTreeMap<(u32, u32), RbImpactOut>,
}

impl Contacts {
    pub(crate) fn begin_step(&mut self) {
        self.impacts.clear();
    }

    pub(crate) fn events<'a>(&'a self, slots: &'a BTreeMap<u32, BodyEntry>) -> Events<'a> {
        Events { slots, min_speed: self.thresholds.min_speed, solved: &self.solved }
    }

    pub(crate) fn collect(&mut self, narrow_phase: &NarrowPhase) {
        let solved = self.solved.get_mut().unwrap_or_else(|error| error.into_inner());
        if solved.is_empty() {
            return;
        }
        solved.sort_unstable_by_key(|sample| sample.key);

        // The pipeline uses one CCD substep per fixed step. Read the surviving
        // manifolds' post-solve normal impulses. A refreshed manifold may have
        // lost points or disappeared, so retain the complete event measurement.
        // Never add both observations of the same solve.
        for pair in narrow_phase.contact_pairs() {
            let key = collider_key(pair);
            let Ok(index) = solved.binary_search_by_key(&key, |sample| sample.key) else {
                continue;
            };
            let impulse: f32 = pair.manifolds.iter()
                .flat_map(|manifold| manifold.points.iter())
                .map(|contact| contact.data.impulse)
                .sum();
            let impact = &mut solved[index].impact;
            impact.impulse = impact.impulse.max(impulse);
        }

        for sample in solved.drain(..) {
            let impact = sample.impact;
            self.impacts.entry((impact.slot_a, impact.slot_b))
                .and_modify(|previous| {
                    previous.impulse += impact.impulse;
                    if impact.closing_speed > previous.closing_speed {
                        previous.closing_speed = impact.closing_speed;
                        previous.point = impact.point;
                    }
                })
                .or_insert(impact);
        }
    }

    pub(crate) fn export(&self, output: &mut [RbImpactOut]) -> u32 {
        let mut written = 0;
        for impact in self.impacts.values() {
            if written == output.len() {
                break;
            }
            if impact.impulse > 0.0 && impact.impulse >= self.thresholds.min_impulse {
                output[written] = *impact;
                written += 1;
            }
        }
        written as u32
    }
}
