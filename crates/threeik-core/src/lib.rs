use std::cell::RefCell;
use std::ops::{Add, Sub};

const HEADER_LEN: usize = 10;
const NODE_LEN: usize = 11;
const CONSTRAINT_LEN: usize = 10;
const EPSILON: f64 = 0.001;

thread_local! {
    static WORKSPACE: RefCell<Workspace> = RefCell::new(Workspace::default());
}

#[no_mangle]
pub extern "C" fn reserve(len: usize) -> *mut f64 {
    WORKSPACE.with(|workspace| {
        let mut workspace = workspace.borrow_mut();
        let buffer = &mut workspace.buffer;
        if buffer
            .try_reserve(len.saturating_sub(buffer.len()))
            .is_err()
        {
            return std::ptr::null_mut();
        }
        buffer.resize(len, 0.0);
        buffer.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn solve(len: usize) -> i32 {
    WORKSPACE.with(|workspace| match workspace.borrow_mut().solve(len) {
        Some(()) => 0,
        None => 1,
    })
}

#[derive(Clone, Copy, Default)]
struct Vec3 {
    x: f64,
    y: f64,
    z: f64,
}

impl Vec3 {
    const ZERO: Self = Self::new(0.0, 0.0, 0.0);

    const fn new(x: f64, y: f64, z: f64) -> Self {
        Self { x, y, z }
    }

    fn read(values: &[f64]) -> Self {
        Self::new(values[0], values[1], values[2])
    }

    fn scaled(self, factor: f64) -> Self {
        Self::new(self.x * factor, self.y * factor, self.z * factor)
    }

    fn dot(self, other: Self) -> f64 {
        self.x * other.x + self.y * other.y + self.z * other.z
    }

    fn cross(self, other: Self) -> Self {
        Self::new(
            self.y * other.z - self.z * other.y,
            self.z * other.x - self.x * other.z,
            self.x * other.y - self.y * other.x,
        )
    }

    fn length_squared(self) -> f64 {
        self.dot(self)
    }

    fn components(self) -> [f64; 3] {
        [self.x, self.y, self.z]
    }

    fn is_finite(self) -> bool {
        self.components().into_iter().all(f64::is_finite)
    }
}

impl Add for Vec3 {
    type Output = Self;

    fn add(self, other: Self) -> Self {
        Self::new(self.x + other.x, self.y + other.y, self.z + other.z)
    }
}

impl Sub for Vec3 {
    type Output = Self;

    fn sub(self, other: Self) -> Self {
        Self::new(self.x - other.x, self.y - other.y, self.z - other.z)
    }
}

#[derive(Clone, Copy, Default)]
struct Quat {
    axis: Vec3,
    w: f64,
}

impl Quat {
    const AXES: [Vec3; 3] = [
        Vec3::new(1.0, 0.0, 0.0),
        Vec3::new(0.0, 1.0, 0.0),
        Vec3::new(0.0, 0.0, 1.0),
    ];

    fn read(values: &[f64]) -> Self {
        Self {
            axis: Vec3::read(values),
            w: values[3],
        }
    }

    fn product(self, other: Self) -> Self {
        Self {
            axis: self.axis.scaled(other.w)
                + other.axis.scaled(self.w)
                + self.axis.cross(other.axis),
            w: self.w * other.w - self.axis.dot(other.axis),
        }
    }

    fn conjugate(self) -> Self {
        Self {
            axis: self.axis.scaled(-1.0),
            w: self.w,
        }
    }

    fn rotate(self, vector: Vec3) -> Vec3 {
        let tangent = self.axis.cross(vector).scaled(2.0);
        vector + tangent.scaled(self.w) + self.axis.cross(tangent)
    }

    fn with_matrix_sign(self) -> Self {
        let xx = self.axis.x * (self.axis.x + self.axis.x);
        let yy = self.axis.y * (self.axis.y + self.axis.y);
        let zz = self.axis.z * (self.axis.z + self.axis.z);
        let m11 = 1.0 - (yy + zz);
        let m22 = 1.0 - (xx + zz);
        let m33 = 1.0 - (xx + yy);
        let component = if m11 + m22 + m33 > 0.0 {
            self.w
        } else if m11 > m22 && m11 > m33 {
            self.axis.x
        } else if m22 > m33 {
            self.axis.y
        } else {
            self.axis.z
        };
        if component < 0.0 {
            return Self {
                axis: self.axis.scaled(-1.0),
                w: -self.w,
            };
        }
        self
    }

    fn log(self) -> Vec3 {
        let length = self.axis.length_squared().sqrt();
        if length < 1e-12 {
            return Vec3::ZERO;
        }
        let sign = if self.w < 0.0 { -1.0 } else { 1.0 };
        self.axis
            .scaled((sign * 2.0 * length.atan2(self.w.abs())) / length)
    }

    fn rotate_on_axis(self, axis: Vec3, angle: f64) -> Self {
        let (sin, cos) = (angle * 0.5).sin_cos();
        self.product(Self {
            axis: axis.scaled(sin),
            w: cos,
        })
    }

    fn is_finite(self) -> bool {
        self.axis.is_finite() && self.w.is_finite()
    }
}

#[derive(Clone, Copy, Default)]
struct Transform {
    position: Vec3,
    rotation: Quat,
    scale: f64,
}

impl Transform {
    fn compose(self, local: Self) -> Self {
        Self {
            position: self.position + self.rotation.rotate(local.position.scaled(self.scale)),
            rotation: self.rotation.product(local.rotation),
            scale: self.scale * local.scale,
        }
    }
}

struct Node {
    parent: usize,
    local: Transform,
    mass: f64,
    rotatable: bool,
}

impl Node {
    fn read(index: usize, values: &[f64]) -> Option<Self> {
        let parent = match index {
            0 if values[0] == -1.0 => 0,
            1 if values[0] == 0.0 => 0,
            2.. => read_index(values[0]).filter(|&parent| (1..index).contains(&parent))?,
            _ => return None,
        };
        let scale = values[8];
        if scale <= 0.0 || values[9] < 0.0 {
            return None;
        }
        Some(Self {
            parent,
            local: Transform {
                position: Vec3::read(&values[1..4]),
                rotation: Quat::read(&values[4..8]),
                scale,
            },
            mass: values[9],
            rotatable: values[10] != 0.0,
        })
    }
}

struct Constraint {
    effector: usize,
    target: Vec3,
    target_rotation: Quat,
    position_weight: f64,
    rotation_weight: f64,
}

struct Settings {
    iterations: usize,
    position_step: f64,
    position_threshold: f64,
    angular_step: f64,
    root_step: f64,
    root_clamp: f64,
    com_gain: f64,
}

#[derive(Default)]
struct Workspace {
    buffer: Vec<f64>,
    nodes: Vec<Node>,
    constraints: Vec<Constraint>,
    world: Vec<Transform>,
    rotations: Vec<Vec3>,
}

impl Workspace {
    fn solve(&mut self, len: usize) -> Option<()> {
        let Self {
            buffer,
            nodes,
            constraints,
            world,
            rotations,
        } = self;
        let values = buffer.get_mut(..len)?;
        let header = values.get(..HEADER_LEN)?;
        let node_count = read_index(header[0]).filter(|&count| count >= 2)?;
        let constraint_count = read_index(header[1])?;
        let hull_count = read_index(header[2])?;
        let node_end = HEADER_LEN.checked_add(node_count.checked_mul(NODE_LEN)?)?;
        let constraint_end = node_end.checked_add(constraint_count.checked_mul(CONSTRAINT_LEN)?)?;
        let end = constraint_end.checked_add(hull_count.checked_mul(2)?)?;
        if end != len || !values.iter().all(|value| value.is_finite()) {
            return None;
        }
        let scale = header[5];
        if scale == 0.0 {
            return None;
        }
        let settings = Settings {
            iterations: read_index(header[3].ceil().max(0.0))?,
            position_step: header[4] / (EPSILON * scale * scale),
            position_threshold: 1e-10 * scale * scale,
            angular_step: header[4] * header[9],
            root_step: header[6],
            root_clamp: header[7],
            com_gain: header[8],
        };
        let (header_and_nodes, rest) = values.split_at_mut(node_end);
        let node_values = &mut header_and_nodes[HEADER_LEN..];
        let (constraint_values, hull) = rest.split_at(constraint_end - node_end);
        nodes.clear();
        for (index, node) in node_values.chunks_exact(NODE_LEN).enumerate() {
            nodes.push(Node::read(index, node)?);
        }
        constraints.clear();
        for constraint in constraint_values.chunks_exact(CONSTRAINT_LEN) {
            let effector =
                read_index(constraint[0]).filter(|&index| (1..node_count).contains(&index))?;
            constraints.push(Constraint {
                effector,
                target: Vec3::read(&constraint[1..4]),
                target_rotation: Quat::read(&constraint[4..8]),
                position_weight: constraint[8],
                rotation_weight: constraint[9],
            });
        }
        if constraints.is_empty() || settings.iterations == 0 {
            return Some(());
        }

        world.resize(node_count, Transform::default());
        rotations.resize(node_count, Vec3::ZERO);
        for _ in 0..settings.iterations {
            world[0] = nodes[0].local;
            for (index, node) in nodes.iter().enumerate().skip(1) {
                world[index] = world[node.parent].compose(node.local);
            }
            rotations.fill(Vec3::ZERO);
            let mut translation = Vec3::ZERO;
            for constraint in constraints.iter() {
                translation =
                    translation + accumulate(constraint, &settings, nodes, world, rotations);
            }
            if settings.com_gain > 0.0 && !hull.is_empty() {
                translation =
                    translation + support_correction(nodes, world, hull, settings.com_gain);
            }
            apply_rotations(nodes, rotations);
            apply_translation(&mut nodes[1], world[0], translation, settings.root_clamp);
        }

        if nodes
            .iter()
            .any(|node| !node.local.position.is_finite() || !node.local.rotation.is_finite())
        {
            return None;
        }
        for (values, node) in node_values
            .chunks_exact_mut(NODE_LEN)
            .zip(nodes.iter())
            .skip(1)
        {
            values[1..4].copy_from_slice(&node.local.position.components());
            values[4..7].copy_from_slice(&node.local.rotation.axis.components());
            values[7] = node.local.rotation.w;
        }
        Some(())
    }
}

fn read_index(value: f64) -> Option<usize> {
    (value >= 0.0 && value < usize::MAX as f64 && value.fract() == 0.0).then_some(value as usize)
}

fn accumulate(
    constraint: &Constraint,
    settings: &Settings,
    nodes: &[Node],
    world: &[Transform],
    rotations: &mut [Vec3],
) -> Vec3 {
    let effector = world[constraint.effector];
    let position_error = if constraint.position_weight > 0.0 {
        (constraint.target - effector.position).scaled(constraint.position_weight)
    } else {
        Vec3::ZERO
    };
    let rotation_error = if constraint.rotation_weight > 0.0 {
        constraint
            .target_rotation
            .product(effector.rotation.with_matrix_sign().conjugate())
            .log()
            .scaled(constraint.rotation_weight)
    } else {
        Vec3::ZERO
    };
    let move_effector = position_error.length_squared() > settings.position_threshold;
    let rotate_effector = rotation_error.length_squared() > 1e-10;
    if !move_effector && !rotate_effector {
        return Vec3::ZERO;
    }

    let sin = EPSILON.sin();
    let sin_half = (EPSILON * 0.5).sin();
    let cos_minus_one = -2.0 * sin_half * sin_half;
    let mut joint = constraint.effector;
    while joint != 0 {
        if nodes[joint].rotatable {
            let transform = world[joint];
            let lever = effector.position - transform.position;
            let lever_projection = lever.dot(position_error);
            let mut delta = rotations[joint].components();
            for (component, local_axis) in Quat::AXES.into_iter().enumerate() {
                let axis = transform.rotation.rotate(local_axis);
                if move_effector {
                    let circular = axis.cross(lever).dot(position_error) * sin;
                    let radial = (lever_projection - axis.dot(lever) * axis.dot(position_error))
                        * cos_minus_one;
                    delta[component] += (circular + radial) * settings.position_step;
                }
                if rotate_effector {
                    delta[component] += axis.dot(rotation_error) * settings.angular_step;
                }
            }
            rotations[joint] = Vec3::read(&delta);
        }
        joint = nodes[joint].parent;
    }

    if move_effector {
        return position_error.scaled(settings.root_step);
    }
    Vec3::ZERO
}

fn apply_rotations(nodes: &mut [Node], rotations: &[Vec3]) {
    for (node, delta) in nodes.iter_mut().zip(rotations).skip(1) {
        for (axis, component) in Quat::AXES.into_iter().zip(delta.components()) {
            let angle = component.clamp(-0.2, 0.2);
            if angle.abs() > 1e-6 {
                node.local.rotation = node.local.rotation.rotate_on_axis(axis, angle);
            }
        }
    }
}

fn apply_translation(root: &mut Node, parent: Transform, mut translation: Vec3, clamp: f64) {
    let length_squared = translation.length_squared();
    if length_squared <= 1e-12 {
        return;
    }
    let length = length_squared.sqrt();
    if length > clamp {
        translation = translation.scaled(clamp / length);
    }
    root.local.position = root.local.position
        + parent
            .rotation
            .conjugate()
            .rotate(translation)
            .scaled(1.0 / parent.scale);
}

fn support_correction(nodes: &[Node], world: &[Transform], hull: &[f64], gain: f64) -> Vec3 {
    let mut center = Vec3::ZERO;
    let mut total_mass = 0.0;
    for (node, transform) in nodes.iter().zip(world).skip(1) {
        if node.mass > 0.0 {
            center.x += transform.position.x * node.mass;
            center.z += transform.position.z * node.mass;
            total_mass += node.mass;
        }
    }
    if total_mass == 0.0 {
        return Vec3::ZERO;
    }
    center = center.scaled(1.0 / total_mass);
    (closest_support(center, hull) - center).scaled(gain)
}

fn closest_support(point: Vec3, hull: &[f64]) -> Vec3 {
    let points = hull
        .chunks_exact(2)
        .map(|pair| Vec3::new(pair[0], 0.0, pair[1]));
    let first = Vec3::new(hull[0], 0.0, hull[1]);
    if hull.len() == 2 {
        return first;
    }
    let mut inside = hull.len() > 4;
    let mut closest = first;
    let mut shortest = f64::INFINITY;
    for (start, end) in points.clone().zip(points.cycle().skip(1)) {
        let segment = end - start;
        let offset = point - start;
        inside &= segment.x * offset.z - segment.z * offset.x >= 0.0;
        let fraction = (offset.dot(segment) / segment.length_squared().max(1e-9)).clamp(0.0, 1.0);
        let candidate = start + segment.scaled(fraction);
        let distance = (candidate - point).length_squared();
        if distance < shortest {
            shortest = distance;
            closest = candidate;
        }
    }
    if inside {
        return point;
    }
    closest
}

#[cfg(test)]
mod tests {
    use super::{reserve, solve, WORKSPACE};

    #[test]
    fn half_turn_uses_the_matrix_quaternion_sign() {
        let header = [2.0, 1.0, 0.0, 1.0, 0.15, 1.0, 0.0, 0.0, 0.0, 1.0];
        let parent = [-1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0];
        let first_rotation_component = header.len() + parent.len() + 4;
        for component in 0..4 {
            let mut root = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0];
            root[4 + component] = -1.0;
            let mut constraint = [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0];
            let target_component = if component == 3 { 0 } else { 3 };
            constraint[4 + target_component] = 1.0;
            let packet = [header.as_slice(), &parent, &root, &constraint].concat();

            assert!(!reserve(packet.len()).is_null());
            WORKSPACE.with(|workspace| workspace.borrow_mut().buffer.copy_from_slice(&packet));
            assert_eq!(solve(packet.len()), 0);
            WORKSPACE.with(|workspace| {
                let actual = workspace.borrow().buffer[first_rotation_component + target_component];
                assert!((actual + 0.1f64.sin()).abs() < 1e-12);
            });
        }
    }
}
