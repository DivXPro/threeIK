import { WasmSolver } from './wasm';
import { Vector3, type Bone, type Object3D, type Quaternion } from 'three';
import { solveTypeScript, type IKConstraint, type SolveOptions } from './reference';
export type { IKConstraint, SolveOptions } from './reference';

export type LocalPoint = { id: string; localRoot: Bone; bone: Bone };

export type SolverBackend = 'wasm' | 'typescript';

function finiteVector({ x, y, z }: Vector3 | Quaternion) {
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z);
}

function validate(constraints: readonly IKConstraint[], options: SolveOptions) {
  const { iterations = 8, scale = 1 } = options;
  if (!Number.isInteger(iterations) || iterations < 0)
    throw new RangeError('Invalid IK iterations');
  if (!Number.isFinite(scale) || scale <= 0) throw new RangeError('Invalid IK scale');
  const gains = [
    options.step,
    options.rootStep,
    options.rootClamp,
    options.comGain,
    options.rotGain,
  ];
  if (
    gains.some((value) => value !== undefined && !Number.isFinite(value)) ||
    (options.rootClamp ?? 0) < 0 ||
    options.comSupport?.some((point) => !finiteVector(point))
  ) {
    throw new RangeError('Invalid IK parameters');
  }
  for (const { root, effector, target, targetRot, posWeight, rotWeight } of constraints) {
    let node: Object3D | null = effector;
    while (node && node !== root) node = node.parent;
    if (!node) throw new RangeError('IK effector is outside the root hierarchy');
    if (
      !finiteVector(target) ||
      (targetRot && (!finiteVector(targetRot) || !Number.isFinite(targetRot.w))) ||
      !Number.isFinite(posWeight ?? 1) ||
      !Number.isFinite(rotWeight ?? 0)
    ) {
      throw new RangeError('Invalid IK constraint');
    }
  }
}

export class FullbodySolver {
  private wasm?: WasmSolver;
  private disposed = false;
  private active: SolverBackend = 'typescript';
  private readonly requested: SolverBackend | 'auto';

  constructor({ backend = 'auto' }: { backend?: SolverBackend | 'auto' } = {}) {
    this.requested = backend;
    if (backend === 'typescript') return;
    try {
      this.wasm = new WasmSolver();
      this.active = 'wasm';
    } catch (error) {
      if (backend === 'wasm') throw error;
    }
  }

  get backend() {
    return this.active;
  }

  dispose() {
    this.wasm = undefined;
    this.disposed = true;
  }

  solve(constraints: readonly IKConstraint[], options: SolveOptions = {}): void {
    if (this.disposed) throw new Error('FullbodySolver is disposed');
    if (!constraints.length) return;
    validate(constraints, options);
    if (this.wasm?.solve(constraints, options)) {
      this.active = 'wasm';
      return;
    }
    if (this.requested === 'wasm')
      throw new Error(
        'WASM requires one root and positive uniform scales with automatic transforms',
      );
    this.active = 'typescript';
    solveTypeScript(constraints, options);
  }

  solveLocalPoint(
    point: LocalPoint,
    target: Vector3,
    targetRot: Quaternion | undefined,
    scale: number,
    effector: Object3D = point.bone,
    rootOrigin?: Vector3,
  ): void {
    const boundedTarget = target.clone();
    const translateJoint = point.id !== 'hips' && effector === point.localRoot;
    if (translateJoint && rootOrigin) {
      const displacement = boundedTarget.sub(rootOrigin);
      if (displacement.length() > 0.2 * scale) displacement.setLength(0.2 * scale);
      boundedTarget.add(rootOrigin);
    } else if (point.id !== 'hips') {
      const origin = point.localRoot.getWorldPosition(new Vector3());
      let length = 0;
      let current: Object3D | null = effector;
      while (current && current !== point.localRoot) {
        const parent: Object3D | null = current.parent;
        if (!parent) break;
        length += current
          .getWorldPosition(new Vector3())
          .distanceTo(parent.getWorldPosition(new Vector3()));
        current = parent;
      }
      const displacement = boundedTarget.clone().sub(origin);
      if (current === point.localRoot && displacement.length() > length)
        boundedTarget.copy(origin).add(displacement.setLength(length));
    }
    this.solve(
      [
        {
          effector,
          root: point.localRoot,
          target: boundedTarget,
          targetRot,
          rotWeight: targetRot ? 1 : 0,
        },
      ],
      {
        iterations: 6,
        step: 0.12,
        scale,
        allowRootTranslation: point.id === 'hips' || translateJoint,
        rotGain: 0.5,
      },
    );
  }
}
