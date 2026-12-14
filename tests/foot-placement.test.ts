import { Bone, Object3D, Quaternion, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { SkeletonRig } from '../src/core/skeleton-rig';
import {
  FootLockModifier, FootPlacementModifier, PelvisAdjustmentModifier, type FootPlacementTarget,
} from '../src/modifiers/foot-placement';

function bone(parent: Object3D, name: string, x = 0, y = 0) {
  const b = new Bone();
  b.name = name;
  b.position.set(x, y, 0);
  parent.add(b);
  return b;
}

function character() {
  const model = new Object3D();
  const root = bone(model, 'root');
  const pelvis = bone(root, 'pelvis', 0, 2);
  const hip = bone(pelvis, 'hip');
  const knee = bone(hip, 'knee', 0, -1);
  const ankle = bone(knee, 'ankle', 0, -1);
  const other = bone(bone(bone(pelvis, 'hip2', 0.5), 'knee2', 0, -1), 'ankle2', 0, -1);
  const rig = new SkeletonRig(model);
  return { model, root, pelvis, hip, knee, ankle, other, rig };
}

const goal = (position: Vector3, weight = 1): FootPlacementTarget => ({
  hip: 'hip', knee: 'knee', ankle: 'ankle', position, weight,
});
const world = (bone: Bone) => bone.getWorldPosition(new Vector3());
const rotation = (bone: Bone) => bone.getWorldQuaternion(new Quaternion());

describe('FootLockModifier', () => {
  it('blends world position and sole orientation under a transformed model', () => {
    const { rig, model, ankle, knee } = character();
    model.position.set(10, 2, 3);
    model.rotation.y = Math.PI / 2;
    model.scale.setScalar(0.25);
    ankle.rotation.x = 0.4;
    const start = world(ankle);
    const end = start.clone().add(new Vector3(0, 0.25, 0));
    const from = rotation(ankle);
    const to = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), 0.35);
    rig.captureBasePose();
    const lock = new FootLockModifier();
    rig.addModifier(lock);
    lock.setTargets([{ ...goal(end, 0.5), rotation: to }]);
    rig.update(0);
    expect(world(ankle).distanceTo(start.clone().lerp(end, 0.5))).toBeLessThan(1e-6);
    expect(rotation(ankle).angleTo(from.clone().slerp(to, 0.5))).toBeLessThan(1e-6);
    expect(world(knee).x).toBeGreaterThan(start.x);
    lock.setTargets([{ ...goal(end), rotation: to, pole: new Vector3(0, 2, 3) }]);
    rig.update(0);
    expect(world(knee).x).toBeLessThan(start.x);
    expect(rotation(ankle).angleTo(to)).toBeLessThan(1e-6);
  });

  it('uses the sampled bend and preserves animated ankle orientation when no rotation is requested', () => {
    const { rig, hip, knee, ankle } = character();
    hip.rotation.z = -0.2;
    knee.rotation.z = 0.4;
    rig.captureBasePose();
    const before = rotation(ankle);
    const lock = new FootLockModifier();
    lock.setTargets([goal(new Vector3(0, 0.8, 0))]);
    rig.addModifier(lock);
    rig.update(0);
    expect(world(knee).x).toBeLessThan(-0.5);
    expect(world(ankle).y).toBeCloseTo(0.8, 6);
    expect(rotation(ankle).angleTo(before)).toBeLessThan(1e-6);
  });
});

describe('PelvisAdjustmentModifier', () => {
  it('bounds world vertical relief even with a rotated parent bone and scaled model', () => {
    const { rig, model, root, hip, knee, pelvis, ankle } = character();
    model.scale.setScalar(0.1);
    model.rotation.z = 0.3;
    root.rotation.z = -0.3;
    rig.captureBasePose();
    const start = world(pelvis);
    const adjust = new PelvisAdjustmentModifier('pelvis');
    adjust.setTargets([goal(world(ankle).add(new Vector3(0, -0.3, 0)))], 0.05);
    rig.addModifier(adjust);
    rig.update(0);
    expect(world(pelvis).distanceTo(start.add(new Vector3(0, -0.05, 0)))).toBeLessThan(1e-6);
    expect(hip.quaternion.angleTo(new Quaternion())).toBe(0);
    expect(knee.quaternion.angleTo(new Quaternion())).toBe(0);
  });
});

describe('FootPlacementModifier', () => {
  it('shares the minimum pelvis adjustment across both legs using pre-adjustment targets', () => {
    const { rig, pelvis, ankle, other } = character();
    const placement = new FootPlacementModifier('pelvis');
    const left = goal(new Vector3(0, -0.4, 0), 0.5);
    const right = { ...goal(new Vector3(0.5, 0.4, 0), 0.5), hip: 'hip2', knee: 'knee2', ankle: 'ankle2' };
    placement.setTargets([left, right], 0.3);
    rig.addModifier(placement);
    rig.update(0);
    expect(world(pelvis).y).toBeCloseTo(1.8, 6);
    expect(world(ankle).y).toBeCloseTo(-0.2, 6);
    expect(world(other).y).toBeCloseTo(0.2, 6);
    expect(placement.toJSON()).toMatchObject({ pelvis: 'pelvis', maxPelvisOffset: 0.3 });
  });

  it('corrects sole orientation relative to the actual ankle parent through a twist chain', () => {
    const { rig, model, knee, ankle } = character();
    const twist = bone(knee, 'twist', 0, -0.5);
    twist.add(ankle);
    ankle.position.y = -0.5;
    twist.rotation.y = 0.4;
    const placement = new FootPlacementModifier('pelvis');
    rig.addModifier(placement);
    rig.rebind(model);
    const position = new Vector3(0.25, 0.3, 0);
    const desired = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.25);
    placement.setTargets([{ ...goal(position), rotation: desired }], 0);
    rig.update(0);
    expect(world(ankle).distanceTo(position)).toBeLessThan(1e-6);
    expect(rotation(ankle).angleTo(desired)).toBeLessThan(1e-6);
    expect(twist.rotation.y).toBeCloseTo(0.4, 6);
  });

  it('replays the same pose after a seek and releases the lock completely at zero weight', () => {
    const { rig, pelvis, hip, knee, ankle } = character();
    rig.captureBasePose();
    const placement = new FootPlacementModifier('pelvis');
    rig.addModifier(placement);
    const a = goal(new Vector3(0.4, 0.3, 0.1));
    placement.setTargets([a], 0.2);
    rig.update(0);
    const pose = [hip, knee, ankle].map(b => b.quaternion.toArray());
    placement.setTargets([goal(new Vector3(-0.1, -1, 0))], 0.2);
    rig.update(1);
    expect(world(pelvis).y).toBeCloseTo(1.8, 6);
    placement.setTargets([a], 0.2);
    rig.update(0);
    expect([hip, knee, ankle].map(b => b.quaternion.toArray())).toEqual(pose);
    expect(world(ankle).distanceTo(a.position)).toBeLessThan(1e-6);
    placement.setTargets([goal(new Vector3(0, -1, 0), 0)], 0.2);
    rig.update(0);
    expect(world(pelvis).y).toBe(2);
    expect(world(ankle).length()).toBe(0);
  });
});
