import { Bone, Group, Vector3 } from 'three';
import { FullbodySolver } from '@dreamerbird/threeik/fullbody';

function measure(backend) {
  const solver = new FullbodySolver({ backend });
  const model = new Group();
  model.rotation.y = 0.4;
  function add(parent, x, y) {
    const bone = new Bone();
    bone.position.set(x, y, 0);
    parent.add(bone);
    return bone;
  }
  const root = add(model, 0, 0.9);
  const chest = add(add(root, 0, 0.2), 0, 0.25);
  const points = [];
  for (const side of [-1, 1]) {
    const wrist = add(add(add(chest, 0.18 * side, 0), 0.25 * side, -0.05), 0.2 * side, -0.1);
    const foot = add(add(add(root, 0.1 * side, 0), 0, -0.45), 0, -0.45);
    points.push(wrist, foot);
    for (let i = 0; i < 5; ++i) add(add(add(wrist, 0.02, 0), 0.02, 0), 0.02, 0);
  }
  const constraints = [...points, root, chest].map((effector) => ({
    root,
    effector,
    target: effector.getWorldPosition(new Vector3()),
  }));
  const options = {
    iterations: 6,
    step: 0.12,
    comGain: 0.018,
    comSupport: [constraints[1].target, constraints[3].target],
  };
  const origin = constraints[0].target.y;
  const samples = [];
  for (let frame = 0; frame < 600; frame++) {
    constraints[0].target.y = origin + 0.15 * Math.sin(frame * 0.1);
    const start = performance.now();
    solver.solve(constraints, options);
    if (frame >= 100) samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const end = points[0].getWorldPosition(new Vector3());
  solver.dispose();
  return { backend, medianMs: samples[250], p95Ms: samples[475], end };
}
const reference = measure('typescript');
const wasm = measure('wasm');
console.table(
  [reference, wasm].map(({ backend, medianMs, p95Ms }) => ({ backend, medianMs, p95Ms })),
);
console.log({
  medianSpeedup: reference.medianMs / wasm.medianMs,
  finalWristDistance: reference.end.distanceTo(wasm.end),
});
