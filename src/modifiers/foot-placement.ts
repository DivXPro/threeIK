import { MathUtils, Object3D, Quaternion, Vector3 } from 'three';
import { getLocalPoseRotation, getProjectedNormal } from '../core/math';
import type { SkeletonRig } from '../core/skeleton-rig';
import { TwoBoneIkModifier } from './ik/two-bone-ik';
import { Modifier } from './modifier';

/** 世界空间的踝关节目标。接触点到踝的偏移、锁定区间和淡入淡出由调用方采样。 */
export type FootPlacementTarget = {
  hip: string;
  knee: string;
  ankle: string;
  position: Vector3;
  /** 省略时保持动画中的世界朝向。 */
  rotation?: Quaternion;
  weight: number;
  /** 世界空间的膝盖引导点。默认取动画中的弯曲方向。 */
  pole?: Vector3;
};

const _hip = new Vector3();
const _knee = new Vector3();
const _ankle = new Vector3();
const _direction = new Vector3();
const _parent = new Quaternion();
const _rotation = new Quaternion();
const _delta = new Vector3();

function worldPosition(rig: SkeletonRig, index: number, out: Vector3): Vector3 {
  rig.getGlobalPosePosition(index, out);
  return rig.getBoneAt(0).parent?.localToWorld(out) ?? out;
}

function rigRotation(rig: SkeletonRig): Quaternion {
  return rig.getBoneAt(0).parent?.getWorldQuaternion(_parent) ?? _parent.identity();
}

/** 只缓存骨链和求解工作区。每次采样都从当前工作姿势重建目标，不读取上一帧的骨骼。 */
class Leg {
  readonly goal = new Object3D();
  readonly pole = new Object3D();
  readonly orientation = new Quaternion();
  readonly ik: TwoBoneIkModifier;
  readonly hip: number;
  readonly knee: number;
  readonly ankle: number;
  minOffset = 0;
  maxOffset = 0;

  constructor(rig: SkeletonRig, target: FootPlacementTarget) {
    this.hip = rig.boneIndex(target.hip);
    this.knee = rig.boneIndex(target.knee);
    this.ankle = rig.boneIndex(target.ankle);
    this.ik = new TwoBoneIkModifier([{
      rootBone: target.hip, middleBone: target.knee, endBone: target.ankle,
      target: this.goal, poleTarget: this.pole,
    }]);
    this.ik.attach(rig);
  }

  sample(rig: SkeletonRig, target: FootPlacementTarget, weight: number): void {
    worldPosition(rig, this.hip, _hip);
    worldPosition(rig, this.knee, _knee);
    worldPosition(rig, this.ankle, _ankle);
    this.goal.position.copy(_ankle).lerp(target.position, weight);

    // 腿长为半径的可达球与世界竖线相交，得到骨盆可用的位移区间。
    const length = _hip.distanceTo(_knee) + _knee.distanceTo(_ankle);
    const { x, y, z } = _delta.subVectors(this.goal.position, _hip);
    const height = Math.sqrt(Math.max(0, length * length - x * x - z * z));
    this.minOffset = y - height;
    this.maxOffset = y + height;

    rig.getGlobalPoseQuaternion(this.ankle, this.orientation).normalize();
    if (target.rotation) {
      const desired = rigRotation(rig).invert().multiply(target.rotation).normalize();
      this.orientation.slerp(desired, weight);
    }

    // 取原始膝盖偏离髋踝连线的方向。直接把膝盖位置当 pole 会在目标越过小腿时翻膝。
    const pole = this.pole.position;
    if (target.pole && getProjectedNormal(_hip, this.goal.position, target.pole, _direction).lengthSq()) {
      pole.copy(target.pole);
      return;
    }
    getProjectedNormal(_hip, _ankle, _knee, _direction);
    pole.copy(_hip).add(_direction);
    if (!getProjectedNormal(_hip, this.goal.position, pole, _direction).lengthSq()) {
      // 直腿没有弯曲平面。优先使用模型前方，目标也沿前方时改用横轴。
      const rotation = rigRotation(rig);
      const parent = rig.getParentIndex(this.hip);
      if (parent >= 0) rotation.multiply(rig.getGlobalPoseQuaternion(parent, _rotation)).normalize();
      pole.set(0, 0, 1).applyQuaternion(rotation).add(_hip);
      if (!getProjectedNormal(_hip, this.goal.position, pole, _direction).lengthSq()) {
        pole.set(1, 0, 0).applyQuaternion(rotation).add(_hip);
      }
    }
  }

  solve(rig: SkeletonRig): void {
    this.ik.processModification(rig, 0);
    // IK 改写了小腿朝向。沿实际父链换回局部旋转，兼容踝上方的扭转骨。
    rig.getGlobalPoseQuaternion(rig.getParentIndex(this.ankle), _parent);
    rig.setPoseRotation(this.ankle, getLocalPoseRotation(_parent, this.orientation, _rotation));
  }
}

abstract class FootModifier extends Modifier {
  private targets: readonly FootPlacementTarget[] = [];
  private readonly chains = new Map<string, Leg>();
  protected readonly legs: Leg[] = [];

  setTargets(targets: readonly FootPlacementTarget[]): void {
    this.targets = targets;
  }

  override detach(): void {
    this.chains.clear();
    this.legs.length = 0;
    super.detach();
  }

  protected sample(rig: SkeletonRig): void {
    this.legs.length = 0;
    for (const target of this.targets) {
      if (!(target.weight > 0)) continue;
      if (!Number.isFinite(target.position.lengthSq()) || !Number.isFinite(target.weight) ||
          (target.rotation && !Number.isFinite(target.rotation.lengthSq())) ||
          (target.pole && !Number.isFinite(target.pole.lengthSq()))) {
        rig.warnOnce(`foot-target:${target.ankle}`, `Invalid foot target: ${target.ankle}`);
        continue;
      }
      let leg = this.chains.get(target.ankle);
      if (!leg || rig.getBoneName(leg.hip) !== target.hip || rig.getBoneName(leg.knee) !== target.knee) {
        leg = new Leg(rig, target);
        this.chains.set(target.ankle, leg);
      }
      leg.sample(rig, target, Math.min(1, target.weight));
      this.legs.push(leg);
    }
  }

  toJSON(): Record<string, unknown> {
    return {
      targets: this.targets.map(({ hip, knee, ankle, position, rotation, weight, pole }) => ({
        hip, knee, ankle, position: position.toArray(), rotation: rotation?.toArray(), weight, pole: pole?.toArray(),
      })),
    };
  }
}

/** 仅按世界锁点解腿和脚掌朝向，不平移骨盆。 */
export class FootLockModifier extends FootModifier {
  processModification(rig: SkeletonRig, _delta: number): void {
    this.sample(rig);
    for (const leg of this.legs) leg.solve(rig);
  }
}

/** 仅沿世界 Y 轴调整骨盆。maxPelvisOffset 为世界单位的位移上限。 */
export class PelvisAdjustmentModifier extends FootModifier {
  private maxPelvisOffset = 0;

  constructor(private readonly pelvisName: string) {
    super();
  }

  override setTargets(targets: readonly FootPlacementTarget[], maxPelvisOffset = 0): void {
    super.setTargets(targets);
    this.maxPelvisOffset = Number.isFinite(maxPelvisOffset) ? Math.max(0, maxPelvisOffset) : 0;
  }

  processModification(rig: SkeletonRig, _deltaSeconds: number): void {
    this.sample(rig);
    if (!this.maxPelvisOffset || !this.legs.length) return;

    // 取交集中最靠近 0 的点。双脚不能同时够到时平分竖向差距，最后对整个骨盆限幅一次。
    let min = -Infinity;
    let max = Infinity;
    for (const leg of this.legs) {
      min = Math.max(min, leg.minOffset);
      max = Math.min(max, leg.maxOffset);
    }
    const desired = min <= max ? MathUtils.clamp(0, min, max) : (min + max) / 2;
    const offset = MathUtils.clamp(desired, -this.maxPelvisOffset, this.maxPelvisOffset);
    if (!offset) return;

    const pelvis = rig.boneIndex(this.pelvisName);
    const parent = rig.getParentIndex(pelvis);
    _delta.set(0, rig.worldToRigLength(offset), 0).applyQuaternion(rigRotation(rig).invert());
    if (parent >= 0) _delta.applyQuaternion(rig.getGlobalPoseQuaternion(parent, _parent).invert());
    rig.setPosePosition(pelvis, rig.getPosePosition(pelvis, _hip).add(_delta));
  }

  override toJSON(): Record<string, unknown> {
    return { pelvis: this.pelvisName, maxPelvisOffset: this.maxPelvisOffset, ...super.toJSON() };
  }
}

/** 一次采样后先调整骨盆再锁脚，避免半权重目标跟着骨盆漂移。 */
export class FootPlacementModifier extends PelvisAdjustmentModifier {
  override processModification(rig: SkeletonRig, delta: number): void {
    super.processModification(rig, delta);
    for (const leg of this.legs) leg.solve(rig);
  }
}
