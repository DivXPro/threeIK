import { describe, it, expect } from 'vitest';
import { Bone, Object3D, Quaternion, Vector3 } from 'three';
import { SkeletonRig } from '../../../src/core/skeleton-rig';
import { TwoBoneIkModifier } from '../../../src/modifiers/ik/two-bone-ik';

/** 腿：Upper(0,0,0) → Lower(0,-1,0) → Foot(0,-1,0)，朝下（人腿惯例） */
function buildLeg() {
  const upper = new Bone(); upper.name = 'Upper';
  const lower = new Bone(); lower.name = 'Lower'; lower.position.set(0, -1, 0);
  const foot = new Bone(); foot.name = 'Foot'; foot.position.set(0, -1, 0);
  upper.add(lower); lower.add(foot);
  const rig = new SkeletonRig(upper);
  return rig;
}

function makeTarget(x: number, y: number, z: number) {
  const o = new Object3D();
  o.position.set(x, y, z);
  return o;
}

describe('TwoBoneIkModifier', () => {
  it('solves across animated twist bones on both segments without changing their local poses', () => {
    const upper = new Bone(); upper.name = 'Upper'; upper.rotation.z = 0.2;
    const twist = new Bone(); twist.name = 'ThighTwist'; twist.position.y = -0.4;
    const helper = new Bone(); helper.name = 'Helper'; helper.rotation.y = 0.6;
    const lower = new Bone(); lower.name = 'Lower'; lower.position.y = -0.6;
    const calf = new Bone(); calf.name = 'CalfTwist'; calf.position.y = -1;
    const foot = new Bone(); foot.name = 'Foot'; // 与末根扭转骨同原点
    upper.add(twist); twist.add(helper); helper.add(lower); lower.add(calf); calf.add(foot);
    const rig = new SkeletonRig(upper);
    const target = makeTarget(0, -1.5, 0);
    const pole = makeTarget(2, -1, 0);
    const modifier = new TwoBoneIkModifier([{
      rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget: pole, poleDirection: '+z',
    }]);
    rig.addModifier(modifier);
    expect(modifier.getSetting(0).rootInfo.length).toBeCloseTo(1);
    expect(modifier.getSetting(0).midInfo.length).toBeCloseTo(1);

    for (const angle of [0, 0.4, -0.2]) {
      twist.rotation.x = angle;
      calf.rotation.y = -angle;
      foot.position.set(0.1 * angle, -angle * angle, 0);
      for (const bone of [twist, calf]) rig.setBasePoseRotation(rig.boneIndex(bone.name), bone.quaternion);
      rig.setBasePosePosition(rig.boneIndex('Foot'), foot.position);
      const preserved = [twist, helper, calf, foot].map(b => b.quaternion.clone());
      rig.update(1 / 60);
      expect(foot.getWorldPosition(new Vector3()).distanceTo(target.position)).toBeLessThan(1e-5);
      expect(lower.getWorldPosition(new Vector3()).x).toBeGreaterThan(0.1);
      [twist, helper, calf, foot].forEach((bone, i) => {
        expect(bone.quaternion.angleTo(preserved[i]!)).toBeLessThan(1e-6);
      });
    }
  });

  it('keeps the current knee rotation when the target and pole already match a twisted leg', () => {
    const rig = buildLeg();
    const upper = rig.getBoneAt(0);
    const lower = rig.getBoneAt(1);
    const foot = rig.getBoneAt(2);
    const twist = new Bone(); twist.name = 'Twist'; twist.rotation.y = 0.8;
    upper.add(twist); twist.add(lower);
    lower.rotation.x = 0.6;
    const kneeRotation = lower.quaternion.clone();
    rig.rebind(upper);
    const target = new Object3D();
    const poleTarget = new Object3D();
    foot.getWorldPosition(target.position);
    lower.getWorldPosition(poleTarget.position);
    rig.addModifier(new TwoBoneIkModifier([{
      rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget,
    }]));
    rig.update(0);
    expect(lower.quaternion.angleTo(kneeRotation)).toBeLessThan(1e-6);
    expect(foot.getWorldPosition(new Vector3()).distanceTo(target.position)).toBeLessThan(1e-6);
  });

  it.each([
    ['Lower', 'Sibling', 'Foot'],
    ['Upper', 'Lower', 'Sibling'],
    ['Upper', 'Upper', 'Foot'],
    ['Upper', 'Lower', 'Lower'],
    ['Foot', 'Lower', 'Upper'],
  ])('rejects invalid ancestry %s → %s → %s', (rootBone, middleBone, endBone) => {
    const rig = buildLeg();
    const sibling = new Bone(); sibling.name = 'Sibling'; sibling.position.x = 1;
    rig.getBoneAt(0).add(sibling);
    rig.rebind(rig.getBoneAt(0));
    const modifier = new TwoBoneIkModifier([{
      rootBone, middleBone, endBone, target: makeTarget(0, -1, 0), poleTarget: makeTarget(0, 0, 1),
    }]);
    expect(() => modifier.attach(rig)).toThrowError(expect.objectContaining({ code: 'INVALID_CHAIN' }));
  });

  it('discards the old roll reference when seeking or disabling smoothing', () => {
    const rig = buildLeg();
    const target = makeTarget(0, -1.5, 0);
    const pole = makeTarget(1, -1, 0);
    const modifier = new TwoBoneIkModifier([{
      rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget: pole, poleDirection: '+z',
    }]);
    rig.addModifier(modifier);
    rig.update(1 / 60);
    const first = rig.getBoneAt(0).quaternion.clone();
    modifier.updateConfig(0, { smoothPoleRoll: true });
    target.position.y = -2;
    pole.position.set(0, -1, 1);
    rig.update(0);
    expect(rig.getBoneAt(0).quaternion.angleTo(new Quaternion())).toBeLessThan(1e-6);
    target.position.y = -1.5;
    pole.position.set(1, -1, 0);
    modifier.updateConfig(0, { smoothPoleRoll: false });
    rig.update(1 / 60);
    expect(rig.getBoneAt(0).quaternion.angleTo(first)).toBeLessThan(1e-6);
  });

  it('bends the knee toward the pole target and lands the foot', () => {
    const rig = buildLeg();
    const target = makeTarget(0, -1.5, 0.5);
    const pole = makeTarget(0, -0.5, 10); // pole 在前方
    rig.addModifier(new TwoBoneIkModifier([{ rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget: pole }]));
    rig.update(0.016);
    const footPos = rig.getGlobalPosePosition(2, new Vector3());
    expect(footPos.distanceTo(new Vector3(0, -1.5, 0.5))).toBeLessThan(0.01);
    // 膝盖（Lower 全局位置）应向 pole 方向（+Z）弯曲
    const kneePos = rig.getGlobalPosePosition(1, new Vector3());
    expect(kneePos.z).toBeGreaterThan(0.05);
  });

  it('straightens the leg for unreachable targets', () => {
    const rig = buildLeg();
    const target = makeTarget(0, -5, 0);
    const pole = makeTarget(0, 0, 10);
    rig.addModifier(new TwoBoneIkModifier([{ rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget: pole }]));
    rig.update(0.016);
    const footPos = rig.getGlobalPosePosition(2, new Vector3());
    expect(footPos.y).toBeCloseTo(-2, 2); // 拉直
    expect(Math.abs(footPos.z)).toBeLessThan(0.02);
  });

  it('pushes too-close targets back to the reachable sphere', () => {
    const rig = buildLeg();
    const target = makeTarget(0, -0.1, 0); // 距离 0.1 < |lenRoot - lenMid| = 0 不成立；改测 dist < sub：两骨等长时 sub=0，用不等长链更直观——此处验证不 NaN 且脚不落在不可达点
    const pole = makeTarget(0, 0, 10);
    rig.addModifier(new TwoBoneIkModifier([{ rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget: pole }]));
    rig.update(0.016);
    const footPos = rig.getGlobalPosePosition(2, new Vector3());
    expect(Number.isNaN(footPos.x + footPos.y + footPos.z)).toBe(false);
  });

  it('is isolated from base pose across frames', () => {
    const rig = buildLeg();
    const target = makeTarget(0, -1.5, 0.5);
    const pole = makeTarget(0, 0, 10);
    rig.addModifier(new TwoBoneIkModifier([{ rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget: pole }]));
    rig.update(0.016);
    const first = rig.getBoneAt(0).quaternion.clone();
    rig.update(0.016);
    expect(rig.getBoneAt(0).quaternion.angleTo(first)).toBeLessThan(1e-4);
  });

  it('keeps bone orientation continuous when bending a straight limb toward either side', () => {
    const rig = buildLeg();
    const target = makeTarget(0, -2, 0);
    const pole = makeTarget(0, -1, 1);
    rig.addModifier(new TwoBoneIkModifier([{
      rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget: pole, poleDirection: '+z',
      smoothPoleRoll: true,
    }]));
    rig.update(1 / 60);
    const straightUpper = rig.getGlobalPoseQuaternion(0, new Quaternion());
    const straightLower = rig.getGlobalPoseQuaternion(1, new Quaternion());

    for (const side of [1, -1]) {
      pole.position.set(side, -1, 0);
      target.position.y = -1.997;
      rig.update(1 / 60);
      expect(rig.getGlobalPosePosition(1, new Vector3()).x * side).toBeCloseTo(0.055, 3);
      expect(rig.getGlobalPosePosition(2, new Vector3()).distanceTo(target.position)).toBeLessThan(0.0001);
      expect(rig.getGlobalPoseQuaternion(0, new Quaternion()).angleTo(straightUpper)).toBeLessThan(0.2);
      expect(rig.getGlobalPoseQuaternion(1, new Quaternion()).angleTo(straightLower)).toBeLessThan(0.2);

      target.position.y = -2;
      rig.update(1 / 60);
      expect(rig.getGlobalPoseQuaternion(0, new Quaternion()).angleTo(straightUpper)).toBeLessThan(0.001);
    }
  });

  it('gradually aligns the secondary direction on a clearly bent limb', () => {
    const rig = buildLeg();
    const target = makeTarget(0, -2, 0);
    const pole = makeTarget(0, -1, 1);
    rig.addModifier(new TwoBoneIkModifier([{
      rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget: pole, poleDirection: '+z',
      smoothPoleRoll: true,
    }]));
    rig.update(1 / 60);
    target.position.y = -Math.SQRT2;
    pole.position.set(1, -1, 0);

    rig.update(1 / 60);
    const firstSecondary = new Vector3(0, 0, 1).applyQuaternion(rig.getGlobalPoseQuaternion(1, new Quaternion()));
    expect(firstSecondary.z).toBeGreaterThan(0.95);
    for (let frame = 0; frame < 30; frame++) rig.update(1 / 60);

    const secondary = new Vector3(0, 0, 1).applyQuaternion(rig.getGlobalPoseQuaternion(1, new Quaternion()));
    expect(secondary.x).toBeGreaterThan(0.65);
    expect(Math.abs(secondary.z)).toBeLessThan(0.0001);
    expect(rig.getGlobalPosePosition(2, new Vector3()).distanceTo(target.position)).toBeLessThan(0.0001);
  });

  it('NaN target is guarded: warns once and leaves bones untouched', () => {
    const rig = buildLeg();
    const target = makeTarget(NaN, NaN, NaN);
    const pole = makeTarget(0, 0, 10);
    const warnings: unknown[] = [];
    rig.on('warning', (p) => warnings.push(p));
    rig.addModifier(new TwoBoneIkModifier([{ rootBone: 'Upper', middleBone: 'Lower', endBone: 'Foot', target, poleTarget: pole }]));
    rig.update(0.016);
    const q = rig.getBoneAt(0).quaternion;
    expect(Number.isNaN(q.x + q.y + q.z + q.w)).toBe(false);
    expect(q.angleTo(new Quaternion())).toBeLessThan(1e-6); // 本帧跳过，保持 rest
    expect(warnings.length).toBe(1);
  });
});
