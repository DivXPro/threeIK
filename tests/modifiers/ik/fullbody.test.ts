import { Bone, Group, Object3D, Quaternion, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { FullbodySolver, type SolverBackend } from '../../../src/fullbody';

function character(scale: number) {
  const model = new Group();
  model.scale.setScalar(scale);
  model.rotation.y = 0.4;
  model.position.set(3, 0, -2);
  const joint = (parent: Object3D, name: string, x: number, y: number) => {
    const bone = new Bone();
    bone.name = name;
    bone.position.set(x, y, 0);
    parent.add(bone);
    return bone;
  };
  const root = joint(model, 'Hips', 0, 0.9);
  const spine = joint(root, 'Spine', 0, 0.4);
  const arm = joint(spine, 'UpperArm', 0.1, 0.08);
  const forearm = joint(arm, 'ForeArm', 0.25, -0.1);
  const wrist = joint(forearm, 'Hand', 0.2, -0.13);
  const foot = joint(root, 'Foot', -0.1, -0.9);
  const tip = new Object3D();
  tip.position.z = 0.08;
  wrist.add(tip);
  return { model, root, spine, arm, wrist, foot, tip };
}

const position = (node: Object3D) => node.getWorldPosition(new Vector3());
const rotation = (node: Object3D) => node.getWorldQuaternion(new Quaternion());

it.each([0.5, 1, 4])('matches the reference across constrained frames at scale %s', (scale) => {
  function run(backend: SolverBackend) {
    const solver = new FullbodySolver({ backend });
    const { root, spine, foot, tip } = character(scale);
    const anchor = position(foot);
    const initial = position(tip);
    const targetRot = new Quaternion()
      .setFromAxisAngle(new Vector3(0, 0, 1), 0.35)
      .multiply(rotation(tip));
    const frames: number[] = [];
    for (let i = 0; i < 12; i++) {
      const target = initial.clone().add(new Vector3(0, 0.12 * scale, 0.02 * scale * Math.sin(i)));
      solver.solve(
        [
          { root, effector: tip, target, targetRot, rotWeight: 1 },
          { root, effector: foot, target: anchor },
          { root, effector: spine, target: position(spine), posWeight: 0.4 },
        ],
        {
          scale,
          step: 0.12,
          iterations: 6,
          lockedBones: new Set([spine]),
          comGain: 0.018,
          comSupport: [anchor, new Vector3(3.1, 0, -2), new Vector3(3, 0, -1.95)],
        },
      );
      expect(solver.backend).toBe(backend);
      expect(spine.quaternion.toArray()).toEqual([0, 0, 0, 1]);
      root.traverse((node) =>
        frames.push(...node.position.toArray(), ...node.quaternion.toArray()),
      );
    }
    expect(rotation(tip).angleTo(targetRot)).toBeLessThan(0.05);
    expect(position(tip).distanceTo(initial)).toBeGreaterThan(0.05 * scale);
    solver.dispose();
    return frames;
  }
  const expected = run('typescript');
  const actual = run('wasm');
  expect(Math.max(...actual.map((v, i) => Math.abs(v - expected[i]!)))).toBeLessThan(1e-7);
});

it.each(['typescript', 'wasm'] as const)('bounds an unreachable local goal with %s', (backend) => {
  const solver = new FullbodySolver({ backend });
  const { root, arm, wrist, foot } = character(1);
  const anchor = position(foot);
  const before = position(wrist);
  solver.solveLocalPoint(
    { id: 'armL', bone: wrist, localRoot: arm },
    before.clone().add(new Vector3(0, 5, 0)),
    undefined,
    1,
  );
  expect(position(wrist).distanceTo(before)).toBeGreaterThan(0.01);
  expect(position(foot).distanceTo(anchor)).toBeLessThan(1e-8);
  expect(root.quaternion.toArray()).toEqual([0, 0, 0, 1]);
  expect(solver.backend).toBe(backend);
  solver.dispose();
});

it('automatically falls back for nonuniform scale and resumes WASM after a rig change', () => {
  const solver = new FullbodySolver();
  const { root, model, wrist } = character(1);
  model.scale.x = 2;
  const target = position(wrist).add(new Vector3(0, 0.1, 0));
  solver.solve([{ root, effector: wrist, target }]);
  expect(solver.backend).toBe('typescript');
  model.scale.x = 1;
  wrist.scale.y = Math.fround(0.99999994);
  const tip = new Object3D();
  wrist.add(tip);
  solver.solve([{ root, effector: tip, target }]);
  expect(solver.backend).toBe('wasm');
  solver.dispose();
  expect(() => solver.solve([])).toThrow(/disposed/);
});

it('keeps the Three.js rotation direction at 180 degrees without rewriting unrelated Euler angles', () => {
  const root = new Bone();
  root.quaternion.set(0, 0, 0, -1);
  const tip = new Bone();
  tip.position.x = 1;
  const other = new Bone();
  other.rotation.z = 2 * Math.PI + 0.1;
  root.add(tip, other);
  const solver = new FullbodySolver({ backend: 'wasm' });
  solver.solve(
    [
      {
        root,
        effector: root,
        target: new Vector3(),
        posWeight: 0,
        targetRot: new Quaternion(0, 0, 1, 0),
        rotWeight: 1,
      },
    ],
    { iterations: 1 },
  );
  expect(position(tip).y).toBeCloseTo(Math.sin(0.2), 10);
  expect(other.rotation.z).toBe(2 * Math.PI + 0.1);
  solver.dispose();
});

it.each(['auto', 'typescript', 'wasm'] as const)(
  'rejects invalid inputs before changing the pose in %s',
  (backend) => {
    const solver = new FullbodySolver({ backend });
    const { root, wrist, model } = character(1);
    const positionBefore = root.position.clone();
    const constraint = { root, effector: wrist, target: new Vector3(1, 2, 3) };
    model.scale.x = 2;
    expect(() => solver.solve([constraint], { rootStep: Infinity })).toThrow(RangeError);
    wrist.removeFromParent();
    expect(() => solver.solve([constraint])).toThrow(/hierarchy/);
    expect(root.position).toEqual(positionBefore);
    solver.dispose();
  },
);
