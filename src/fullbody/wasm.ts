import { Matrix4, Quaternion, Vector2, Vector3, type Bone, type Object3D } from 'three';
import binary from './kernel.js';
import { boneWeight, convexHull, type IKConstraint, type SolveOptions } from './reference';

type Kernel = {
  memory: WebAssembly.Memory;
  reserve(length: number): number;
  solve(length: number): number;
};

let compiled: WebAssembly.Module | undefined;

function instantiate(): Kernel {
  compiled ??= new WebAssembly.Module(Uint8Array.from(atob(binary), (c) => c.charCodeAt(0)));
  return new WebAssembly.Instance(compiled).exports as Kernel;
}

const header = 10;
const nodeStride = 11;
const constraintStride = 10;

// glTF 的 Float32 变换分解后，等比缩放的三个分量可能相差数个 ULP。
const scaleTolerance = 1e-6;

function uniform({ x, y, z }: Vector3) {
  return x > 0 && Math.max(Math.abs(x - y), Math.abs(x - z)) <= scaleTolerance * x;
}

export class WasmSolver {
  private readonly kernel = instantiate();
  private readonly nodes: Object3D[] = [];
  private readonly index = new Map<Object3D, number>();
  private readonly position = new Vector3();
  private readonly rotation = new Quaternion();
  private readonly scale = new Vector3();
  private readonly matrix = new Matrix4();

  solve(constraints: readonly IKConstraint[], options: SolveOptions): boolean {
    const { nodes, index, position, rotation, scale, matrix, kernel } = this;
    const root = constraints[0]!.root;
    if (root.parent) {
      root.parent.updateWorldMatrix(true, false);
      const world = root.parent.matrixWorld;
      world.decompose(position, rotation, scale);
      if (!uniform(scale)) return false;
      matrix.compose(position, rotation, scale);
      if (
        matrix.elements.some((v, i) => Math.abs(v - world.elements[i]!) > scaleTolerance * scale.x)
      )
        return false;
    } else {
      position.set(0, 0, 0);
      rotation.identity();
      scale.setScalar(1);
    }

    // 挂点可在两次求解间增删，索引必须与当前骨架一致。
    nodes.length = 0;
    index.clear();
    root.traverse((node) => index.set(node, nodes.push(node)));
    if (constraints.some((c) => c.root !== root || !index.has(c.effector))) return false;
    if (
      nodes.some(
        (n) => !uniform(n.scale) || !n.matrixAutoUpdate || n.matrixWorldAutoUpdate === false,
      )
    )
      return false;

    const hull = convexHull((options.comSupport ?? []).map(({ x, z }) => new Vector2(x, z)));
    const count = nodes.length + 1;
    const length =
      header + nodeStride * count + constraintStride * constraints.length + hull.length * 2;
    const ptr = kernel.reserve(length);
    if (!ptr) throw new RangeError('Failed to reserve threeIK WASM memory');
    let data = new Float64Array(kernel.memory.buffer, ptr, length);
    const { step = 0.15, scale: size = 1, allowRootTranslation = true } = options;
    data.set([
      count,
      constraints.length,
      hull.length,
      options.iterations ?? 8,
      step,
      size,
      allowRootTranslation ? options.rootStep ?? step : 0,
      (options.rootClamp ?? 0.08) * size,
      allowRootTranslation ? options.comGain ?? 0 : 0,
      options.rotGain ?? 1,
    ]);
    data.set(
      [
        -1,
        position.x,
        position.y,
        position.z,
        rotation.x,
        rotation.y,
        rotation.z,
        rotation.w,
        scale.x,
        0,
        0,
      ],
      header,
    );
    let cursor = header + nodeStride;
    for (const node of nodes) {
      const bone = node as Bone;
      data[cursor] = node === root ? 0 : index.get(node.parent!)!;
      node.position.toArray(data, cursor + 1);
      node.quaternion.toArray(data, cursor + 4);
      data[cursor + 8] = node.scale.x;
      data[cursor + 9] = bone.isBone ? boneWeight(node.name) : 0;
      data[cursor + 10] = Number(!!bone.isBone && !options.lockedBones?.has(bone));
      cursor += nodeStride;
    }
    for (const c of constraints) {
      data[cursor] = index.get(c.effector)!;
      c.target.toArray(data, cursor + 1);
      if (c.targetRot) c.targetRot.toArray(data, cursor + 4);
      else data.set([0, 0, 0, 1], cursor + 4);
      data[cursor + 8] = c.posWeight ?? 1;
      data[cursor + 9] = c.targetRot ? c.rotWeight ?? 0 : 0;
      cursor += constraintStride;
    }
    for (const point of hull) {
      point.toArray(data, cursor);
      cursor += 2;
    }

    const status = kernel.solve(length);
    if (status !== 0) throw new Error('threeIK WASM solve failed: ' + status);
    // Rust 在求解期间扩容时，原有的内存视图会失效。
    if (data.buffer !== kernel.memory.buffer)
      data = new Float64Array(kernel.memory.buffer, ptr, length);
    root.position.fromArray(data, header + nodeStride + 1);
    cursor = header + nodeStride;
    for (const node of nodes) {
      const q = node.quaternion;
      if (
        data[cursor + 10] &&
        (q.x !== data[cursor + 4] ||
          q.y !== data[cursor + 5] ||
          q.z !== data[cursor + 6] ||
          q.w !== data[cursor + 7])
      ) {
        q.fromArray(data, cursor + 4);
      }
      cursor += nodeStride;
    }
    root.updateWorldMatrix(true, true);
    return true;
  }
}
