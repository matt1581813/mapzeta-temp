//! Rapier ownership, stable caller slots and fixed-step simulation.

use crate::abi::*;
use crate::contacts::{Contacts, Motion};
use rapier3d::na::{Isometry3, Point3, Quaternion, Translation3, Unit, UnitQuaternion, Vector3};
use rapier3d::parry::transformation::try_convex_hull;
use rapier3d::prelude::*;
use std::collections::BTreeMap;

pub(crate) struct BodyEntry {
    handle: RigidBodyHandle,
    pub(crate) motion: Motion,
    dirty: bool,
    /// Precomputed quadratic aerodynamic drag coefficient k = 0.5 * rho * Cd * (A_eff / mass) in 1/m,
    /// derived from each rigid body's true metric collider dimensions and mass. Zero when linear_damping == 0.
    aero_drag_k: f32,
}

pub(crate) struct World {
    gravity: Vector3<f32>,
    parameters: IntegrationParameters,
    pipeline: PhysicsPipeline,
    islands: IslandManager,
    broad_phase: BroadPhaseMultiSap,
    narrow_phase: NarrowPhase,
    bodies: RigidBodySet,
    colliders: ColliderSet,
    impulse_joints: ImpulseJointSet,
    multibody_joints: MultibodyJointSet,
    ccd: CCDSolver,
    slots: BTreeMap<u32, BodyEntry>,
    ground: Option<ColliderHandle>,
    meshes: BTreeMap<u32, ColliderHandle>,
    pub(crate) contacts: Contacts,
    pub(crate) tick: u32,
    pub(crate) dynamic_count: u32,
    awake_count: u32,
}

fn finite(values: &[f32]) -> bool {
    values.iter().all(|value| value.is_finite())
}

fn rotation([x, y, z, w]: [f32; 4]) -> UnitQuaternion<f32> {
    // Compute the norm in f64 so finite f32 components cannot overflow it.
    let norm = ((x as f64).powi(2) + (y as f64).powi(2)
        + (z as f64).powi(2) + (w as f64).powi(2)).sqrt();
    if norm < 1.0e-8 {
        return UnitQuaternion::identity();
    }
    let scale = |v: f32| (v as f64 / norm) as f32;
    UnitQuaternion::new_unchecked(Quaternion::new(scale(w), scale(x), scale(y), scale(z)))
}

fn material(builder: ColliderBuilder, restitution: f32, friction: f32) -> ColliderBuilder {
    builder.restitution(restitution.clamp(0.0, 1.0)).friction(friction.max(0.0))
}

fn points(values: &[f32]) -> Vec<Point3<f32>> {
    values.chunks_exact(3).map(|p| Point3::new(p[0], p[1], p[2])).collect()
}

fn shape(desc: &RbBodyDesc, hull: &[f32]) -> Option<ColliderBuilder> {
    let [hx, hy, hz] = desc.half_extents.map(|v| v.max(0.005));
    let fallback = || ColliderBuilder::cuboid(hx, hy, hz);
    if desc.shape_kind == 0 || desc.hull_vert_count < 4 {
        return Some(fallback());
    }
    let start = (desc.hull_vert_offset as usize).checked_mul(3)?;
    let length = (desc.hull_vert_count as usize).checked_mul(3)?;
    let values = hull.get(start..start.checked_add(length)?)?;
    if !finite(values) {
        return None;
    }
    let vertices = points(values);
    // Parry's infallible hull constructor unwraps its internal Result. Use the
    // fallible entry point, then accept only a three-dimensional convex mesh.
    let convex = try_convex_hull(&vertices).ok().and_then(|(vertices, faces)| {
        if vertices.len() < 4 || faces.len() < 4 {
            return None;
        }
        ColliderBuilder::convex_mesh(vertices, &faces)
    });
    Some(convex.unwrap_or_else(fallback))
}

fn body_builders(desc: &RbBodyDesc, hull: &[f32]) -> Option<(RigidBodyBuilder, ColliderBuilder)> {
    if desc.slot > SLOT_MASK || desc.reserved != 0 || desc.shape_kind > 1
        || !finite(&desc.pos) || !finite(&desc.quat) || !finite(&desc.lin_vel)
        || !finite(&desc.ang_vel) || !finite(&desc.half_extents)
        || !finite(&[desc.mass, desc.friction, desc.restitution,
            desc.linear_damping, desc.angular_damping])
    {
        return None;
    }
    let pose = Isometry3::from_parts(
        Translation3::new(desc.pos[0], desc.pos[1], desc.pos[2]),
        rotation(desc.quat),
    );
    let mut collider = material(shape(desc, hull)?, desc.restitution, desc.friction);
    if desc.collision_groups != 0 {
        let memberships = Group::from_bits_truncate(desc.collision_groups >> 16);
        let filter = Group::from_bits_truncate(desc.collision_groups & 0xffff);
        collider = collider.collision_groups(InteractionGroups::new(memberships, filter));
    }
    let body = if desc.flags & DYNAMIC != 0 {
        collider = collider.mass(desc.mass.max(0.01))
            .user_data(u128::from(desc.slot) + 1)
            .active_events(ActiveEvents::CONTACT_FORCE_EVENTS)
            .contact_force_event_threshold(0.0);
        RigidBodyBuilder::dynamic()
            .linvel(Vector3::from_column_slice(&desc.lin_vel))
            .angvel(Vector3::from_column_slice(&desc.ang_vel))
            .linear_damping(desc.linear_damping.max(0.0))
            .angular_damping(desc.angular_damping.max(0.0))
            .ccd_enabled(desc.flags & CCD != 0)
            .sleeping(desc.flags & START_SLEEPING != 0)
    } else {
        RigidBodyBuilder::fixed()
    };
    Some((body.position(pose), collider))
}

impl World {
    pub(crate) fn new(gravity: Vector3<f32>, dt: f32) -> Self {
        Self {
            gravity,
            parameters: IntegrationParameters {
                dt,
                max_ccd_substeps: 1,
                ..IntegrationParameters::default()
            },
            pipeline: PhysicsPipeline::new(),
            islands: IslandManager::new(),
            broad_phase: BroadPhaseMultiSap::new(),
            narrow_phase: NarrowPhase::new(),
            bodies: RigidBodySet::new(),
            colliders: ColliderSet::new(),
            impulse_joints: ImpulseJointSet::new(),
            multibody_joints: MultibodyJointSet::new(),
            ccd: CCDSolver::new(),
            slots: BTreeMap::new(),
            ground: None,
            meshes: BTreeMap::new(),
            contacts: Contacts::default(),
            tick: 0,
            dynamic_count: 0,
            awake_count: 0,
        }
    }

    pub(crate) fn reset(&mut self) {
        let thresholds = self.contacts.thresholds;
        *self = Self::new(self.gravity, self.parameters.dt);
        self.contacts.thresholds = thresholds;
    }

    pub(crate) fn set_gravity(&mut self, gravity: Vector3<f32>) -> bool {
        if !finite(gravity.as_slice()) {
            return false;
        }
        let changed = (self.gravity - gravity).norm_squared() > 1.0e-8;
        self.gravity = gravity;
        // Wake resting dynamic bodies only when gravity changes direction upward/horizontally
        // (increasing downward gravity keeps floor-supported bodies naturally asleep).
        if changed && (gravity.x.abs() > 1.0e-4 || gravity.y.abs() > 1.0e-4 || gravity.z >= 0.0) {
            for entry in self.slots.values_mut() {
                let body = &mut self.bodies[entry.handle];
                if body.is_dynamic() && body.is_sleeping() {
                    body.wake_up(true);
                    self.awake_count += 1;
                    entry.dirty = true;
                }
            }
        }
        true
    }

    fn remove_static_collider(&mut self, handle: ColliderHandle) {
        self.colliders.remove(handle, &mut self.islands, &mut self.bodies, true);
    }

    pub(crate) fn set_ground(
        &mut self,
        normal: Vector3<f32>,
        offset: f32,
        restitution: f32,
        friction: f32,
    ) -> bool {
        if !finite(normal.as_slice()) || !finite(&[offset, restitution, friction]) {
            return false;
        }
        // Normalize both sides of n·p <= offset. Scaling the normal must not
        // change the plane when the offset is scaled by the same factor.
        let length = normal.cast::<f64>().norm();
        if length == 0.0 {
            return false;
        }
        let distance = (offset as f64 / length) as f32;
        if !distance.is_finite() {
            return false;
        }
        let direction = normal.map(|component| (component as f64 / length) as f32);
        let builder = ColliderBuilder::halfspace(Unit::new_unchecked(direction))
            .translation(direction * distance);
        let collider = material(builder, restitution, friction).build();
        if let Some(old) = self.ground.take() {
            self.remove_static_collider(old);
        }
        self.ground = Some(self.colliders.insert(collider));
        true
    }

    pub(crate) fn add_mesh(
        &mut self,
        key: u32,
        vertices: &[f32],
        indices: &[u32],
        restitution: f32,
        friction: f32,
    ) -> bool {
        let count = vertices.len() / 3;
        if count < 3 || indices.len() < 3 || !indices.len().is_multiple_of(3)
            || !finite(vertices) || !finite(&[restitution, friction])
            || indices.iter().any(|&index| index as usize >= count)
        {
            return false;
        }
        let vertices = points(vertices);
        let mut triangles = Vec::with_capacity(indices.len() / 3);
        for triangle in indices.chunks_exact(3) {
            let [a, b, c] = [triangle[0], triangle[1], triangle[2]];
            let ab = vertices[b as usize] - vertices[a as usize];
            let ac = vertices[c as usize] - vertices[a as usize];
            let area_squared = ab.cross(&ac).norm_squared();
            if area_squared == 0.0 || !area_squared.is_finite() {
                return false;
            }
            triangles.push([a, b, c]);
        }
        // Finish validation and construction before replacing the previous key.
        let collider = material(ColliderBuilder::trimesh(vertices, triangles), restitution, friction)
            .build();
        self.remove_mesh(key);
        self.meshes.insert(key, self.colliders.insert(collider));
        true
    }

    pub(crate) fn remove_mesh(&mut self, key: u32) -> bool {
        let Some(handle) = self.meshes.remove(&key) else {
            return false;
        };
        self.remove_static_collider(handle);
        true
    }

    fn compute_aero_drag_k(desc: &RbBodyDesc, hull: &[f32]) -> f32 {
        if (desc.flags & DYNAMIC) == 0 || desc.linear_damping <= 0.0 {
            return 0.0;
        }
        let (dx, dy, dz) = if desc.shape_kind == 1 && desc.hull_vert_count >= 4 {
            let start = (desc.hull_vert_offset as usize).saturating_mul(3);
            let len = (desc.hull_vert_count as usize).saturating_mul(3);
            if let Some(vals) = hull.get(start..start.saturating_add(len)) {
                let mut min_x = f32::INFINITY;
                let mut min_y = f32::INFINITY;
                let mut min_z = f32::INFINITY;
                let mut max_x = f32::NEG_INFINITY;
                let mut max_y = f32::NEG_INFINITY;
                let mut max_z = f32::NEG_INFINITY;
                for p in vals.chunks_exact(3) {
                    min_x = min_x.min(p[0]);
                    min_y = min_y.min(p[1]);
                    min_z = min_z.min(p[2]);
                    max_x = max_x.max(p[0]);
                    max_y = max_y.max(p[1]);
                    max_z = max_z.max(p[2]);
                }
                (
                    (max_x - min_x).max(0.02),
                    (max_y - min_y).max(0.02),
                    (max_z - min_z).max(0.02),
                )
            } else {
                (
                    (desc.half_extents[0] * 2.0).max(0.02),
                    (desc.half_extents[1] * 2.0).max(0.02),
                    (desc.half_extents[2] * 2.0).max(0.02),
                )
            }
        } else {
            (
                (desc.half_extents[0] * 2.0).max(0.02),
                (desc.half_extents[1] * 2.0).max(0.02),
                (desc.half_extents[2] * 2.0).max(0.02),
            )
        };
        let a_xy = dx * dy;
        let a_yz = dy * dz;
        let a_zx = dz * dx;
        let max_face = a_xy.max(a_yz).max(a_zx);
        let mean_face = (a_xy + a_yz + a_zx) / 3.0;
        // Effective tumbling cross-sectional area emphasizes broadside face for flat glass panes.
        let eff_area = mean_face + 0.35 * max_face;
        let mass = desc.mass.max(0.01);
        // Consistent with engine mass unit (metric tonnes = g/cm^3 * m^3): 0.5 * rho_air(0.001225 t/m^3) * Cd(~3.0 flat/tumbling) ~= 0.0018.
        (0.0018 * (eff_area / mass)).clamp(0.0004, 0.032)
    }

    pub(crate) fn add_bodies(&mut self, descriptors: &[RbBodyDesc], hull: &[f32]) -> u32 {
        let mut added = 0;
        for desc in descriptors {
            let Some((builder, collider)) = body_builders(desc, hull) else {
                continue;
            };
            let aero_drag_k = Self::compute_aero_drag_k(desc, hull);
            self.remove_body(desc.slot);
            let handle = self.bodies.insert(builder);
            self.colliders.insert_with_parent(collider, handle, &mut self.bodies);
            let body = &self.bodies[handle];
            if body.is_dynamic() {
                self.dynamic_count += 1;
                self.awake_count += u32::from(!body.is_sleeping());
            }
            self.slots.insert(desc.slot, BodyEntry {
                handle,
                motion: Motion::capture(body),
                dirty: true,
                aero_drag_k,
            });
            added += 1;
        }
        added
    }

    pub(crate) fn remove_body(&mut self, slot: u32) -> bool {
        let Some(entry) = self.slots.remove(&slot) else {
            return false;
        };
        let body = &self.bodies[entry.handle];
        if body.is_dynamic() {
            self.dynamic_count -= 1;
            self.awake_count -= u32::from(!body.is_sleeping());
        }
        // Rapier removes the attached collider and retires the old generation.
        self.bodies.remove(
            entry.handle,
            &mut self.islands,
            &mut self.colliders,
            &mut self.impulse_joints,
            &mut self.multibody_joints,
            true,
        );
        true
    }

    pub(crate) fn apply_impulses(&mut self, inputs: &[RbImpulseIn]) -> u32 {
        let mut applied = 0;
        for input in inputs {
            if !finite(&input.linear) || !finite(&input.angular) {
                continue;
            }
            let Some(entry) = self.slots.get_mut(&input.slot) else {
                continue;
            };
            let body = &mut self.bodies[entry.handle];
            if !body.is_dynamic() {
                continue;
            }
            let scale = if input.flags & IS_FORCE != 0 { self.parameters.dt } else { 1.0 };
            let linear = Vector3::from_column_slice(&input.linear) * scale;
            let angular = Vector3::from_column_slice(&input.angular) * scale;
            if !finite(linear.as_slice()) || !finite(angular.as_slice()) {
                continue;
            }
            if input.flags & WAKE_UP != 0 {
                if body.is_sleeping() {
                    self.awake_count += 1;
                    entry.dirty = true;
                }
                body.wake_up(true);
            }
            body.apply_impulse(linear, false);
            body.apply_torque_impulse(angular, false);
            applied += 1;
        }
        applied
    }

    pub(crate) fn step(&mut self, requested: u32) -> u32 {
        self.contacts.begin_step();
        for entry in self.slots.values_mut() {
            entry.dirty = false;
        }
        for _ in 0..requested.min(16) {
            // Impulses are applied synchronously at the batch boundary. No
            // queued work can remain when all dynamic bodies are sleeping.
            if self.awake_count == 0 {
                break;
            }
            let dt = self.parameters.dt;
            for entry in self.slots.values_mut() {
                let body = &mut self.bodies[entry.handle];
                if body.is_dynamic() {
                    if !body.is_sleeping() && entry.aero_drag_k > 0.0 {
                        let v = *body.linvel();
                        let speed = v.norm();
                        if speed > 0.25 {
                            // Unconditionally stable implicit quadratic air drag: v' = v / (1 + k * |v| * dt).
                            // Light flat glass panes shed excessive blast/splash speed within meters while
                            // retaining crisp initial freefall acceleration and realistic terminal velocity.
                            let damp = 1.0 / (1.0 + entry.aero_drag_k * speed * dt);
                            body.set_linvel(v * damp, false);
                        }
                    }
                    entry.motion = Motion::capture(body);
                    // A body that goes to sleep during this call must still
                    // publish its final pose to awake-or-dirty consumers.
                    entry.dirty |= !body.is_sleeping();
                }
            }
            let events = self.contacts.events(&self.slots);
            self.pipeline.step(
                &self.gravity,
                &self.parameters,
                &mut self.islands,
                &mut self.broad_phase,
                &mut self.narrow_phase,
                &mut self.bodies,
                &mut self.colliders,
                &mut self.impulse_joints,
                &mut self.multibody_joints,
                &mut self.ccd,
                None,
                &(),
                &events,
            );
            self.contacts.collect(&self.narrow_phase);
            self.tick = self.tick.wrapping_add(1);
            self.awake_count = 0;
            for entry in self.slots.values_mut() {
                let body = &self.bodies[entry.handle];
                if body.is_dynamic() && !body.is_sleeping() {
                    self.awake_count += 1;
                    entry.dirty = true;
                }
            }
        }
        self.awake_count
    }

    pub(crate) fn export_poses(&self, output: &mut [RbPoseOut], filtered: bool) -> u32 {
        let mut written = 0;
        for (&slot, entry) in &self.slots {
            if written == output.len() {
                break;
            }
            let body = &self.bodies[entry.handle];
            let mut state = if !body.is_dynamic() {
                0
            } else if body.is_sleeping() {
                SLEEPING
            } else {
                AWAKE
            };
            if entry.dirty {
                state |= DIRTY;
            }
            if filtered && state & (AWAKE | DIRTY) == 0 {
                continue;
            }
            let p = body.translation();
            let q = body.rotation().quaternion();
            output[written] = RbPoseOut {
                pos: [p.x, p.y, p.z],
                slot_and_state: slot | (state << 24),
                quat: [q.i, q.j, q.k, q.w],
            };
            written += 1;
        }
        written as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacement_retires_rapier_handles_and_colliders() {
        let mut world = World::new(Vector3::zeros(), 1.0 / 60.0);
        let mut desc = RbBodyDesc {
            slot: 7,
            flags: DYNAMIC,
            mass: 1.0,
            half_extents: [0.5; 3],
            ..Default::default()
        };
        assert_eq!(world.add_bodies(&[desc], &[]), 1);
        let old = world.slots[&7].handle;
        let old_collider = world.bodies[old].colliders()[0];
        for n in 1..32 {
            desc.pos[0] = n as f32;
            assert_eq!(world.add_bodies(&[desc], &[]), 1);
            assert_eq!(world.bodies.len(), 1);
            assert_eq!(world.colliders.len(), 1);
        }
        assert!(!world.bodies.contains(old));
        assert!(!world.colliders.contains(old_collider));
        assert!(world.remove_body(7));
        assert_eq!(world.bodies.len(), 0);
        assert_eq!(world.colliders.len(), 0);
    }

    #[test]
    fn ground_and_mesh_replacement_have_independent_ownership() {
        let mut world = World::new(Vector3::zeros(), 1.0 / 60.0);
        let vertices = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        for offset in [0.0, 1.0, 2.0] {
            assert!(world.set_ground(Vector3::z(), offset, 0.0, 0.5));
            assert!(world.add_mesh(0, &vertices, &[0, 1, 2], 0.0, 0.5));
            assert_eq!(world.colliders.len(), 2);
        }
        assert!(world.remove_mesh(0));
        assert_eq!(world.colliders.len(), 1);
        world.reset();
        assert_eq!(world.colliders.len(), 0);
    }

    #[test]
    fn valid_hull_uses_convex_geometry_and_short_hull_uses_box() {
        let mut world = World::new(Vector3::zeros(), 1.0 / 60.0);
        let vertices = [
            0.0, 0.0, 0.0, 1.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0, 0.0, 1.0,
        ];
        let mut desc = RbBodyDesc {
            slot: 1,
            flags: DYNAMIC,
            mass: 1.0,
            shape_kind: 1,
            hull_vert_count: 4,
            half_extents: [0.5; 3],
            ..Default::default()
        };
        assert_eq!(world.add_bodies(&[desc], &vertices), 1);
        let body = &world.bodies[world.slots[&1].handle];
        assert!(world.colliders[body.colliders()[0]].shape().as_convex_polyhedron().is_some());
        desc.hull_vert_count = 3;
        assert_eq!(world.add_bodies(&[desc], &vertices), 1);
        let body = &world.bodies[world.slots[&1].handle];
        assert!(world.colliders[body.colliders()[0]].shape().as_cuboid().is_some());
    }
}
