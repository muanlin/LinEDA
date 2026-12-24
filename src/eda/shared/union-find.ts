/**
 * LinEDA - 通用字符串并查集 (UnionFind)
 *
 * 供连通性预检 (`connectivity-gate`)、原理图 ERC 提取 (`erc-lint`) 等拓扑合并复用。
 */

export class UnionFind {
  private readonly parent = new Map<string, string>();

  find(x: string): string {
    let cur = this.parent.get(x);
    if (cur === undefined) {
      this.parent.set(x, x);
      return x;
    }
    let root = cur;
    while (root !== this.parent.get(root)) {
      const next = this.parent.get(root);
      if (next === undefined) break;
      root = next;
    }
    // 路径压缩
    let node = x;
    while (node !== root) {
      const next = this.parent.get(node);
      this.parent.set(node, root);
      if (next === undefined || next === node) break;
      node = next;
    }
    return root;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      this.parent.set(ra, rb);
    }
  }
}
