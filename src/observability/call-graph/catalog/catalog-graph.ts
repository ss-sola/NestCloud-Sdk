import type { LiveGraph, LiveNode } from '@/observability/transport/types';

export interface CatalogMethod {
  node: LiveNode;
  source: string;
  targets: Set<CatalogMethod>;
}

export interface CatalogOwner {
  instance: object;
  methods: Map<string, CatalogMethod>;
}

// 仅把能在实际依赖对象上确认的 this.method() 和 this.field.method() 作为静态边。
// 字符串和注释中的同名文本没有执行含义。动态分派等交由真实请求补齐。
const TEXT =
  /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60/g;
const DIRECT_CALL = /(?<![\w$.])this\s*\??\.\s*([\w$]+)(?:\s*\??\.\s*([\w$]+))?\s*(?:\?\.\s*)?\(/g;

export function linkCatalogMethods(owners: Map<object, CatalogOwner>): void {
  for (const owner of owners.values()) {
    const dependencies = new Map<string, CatalogOwner>();
    for (const [key, descriptor] of Object.entries(
      Object.getOwnPropertyDescriptors(owner.instance),
    )) {
      const dependency = owners.get(descriptor.value);
      if (dependency) dependencies.set(key, dependency);
    }
    for (const method of owner.methods.values()) {
      const code = method.source.replace(TEXT, ' ');
      for (const [, first, second] of code.matchAll(DIRECT_CALL)) {
        const target = second
          ? dependencies.get(first)?.methods.get(second)
          : owner.methods.get(first);
        if (target) method.targets.add(target);
      }
    }
  }
}

/** 仅返回入口可达子图。遍历集合按实例方法去重，环路保留为边而不递归展开。 */
export function graphFrom(root: CatalogMethod): LiveGraph {
  const graph: LiveGraph = { roots: [root.node.id], nodes: [], edges: [], warnings: [] };
  const reachable = new Set([root]);
  for (const { node, targets } of reachable) {
    graph.nodes.push(node);
    for (const target of targets) {
      graph.edges.push({ from: node.id, to: target.node.id });
      reachable.add(target);
    }
  }
  return graph;
}
