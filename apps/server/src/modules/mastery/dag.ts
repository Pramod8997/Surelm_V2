import type { PoolClient } from 'pg';
import { HttpStatusError } from '../../app.js';

export interface ConceptPrerequisiteEdge {
  readonly conceptId: string;
  readonly prerequisiteId: string;
}

export interface ItemConceptWeight {
  readonly conceptId: string;
  readonly weight: number;
}

export type DagValidationResult =
  | { readonly valid: true; readonly order: string[] }
  | { readonly valid: false; readonly cycle: string[] };

export interface WeightValidationResult {
  readonly valid: boolean;
  readonly sum: number;
  readonly reason?: string;
}

function findCyclePath(
  nodes: readonly string[],
  adj: ReadonlyMap<string, readonly string[]>,
): string[] {
  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];

  const dfs = (node: string): string[] | null => {
    state.set(node, 'visiting');
    stack.push(node);

    const neighbors = adj.get(node) ?? [];
    for (const next of neighbors) {
      const nextState = state.get(next);
      if (nextState === 'visiting') {
        const startIdx = stack.indexOf(next);
        return [...stack.slice(startIdx), next];
      }
      if (nextState === undefined) {
        const found = dfs(next);
        if (found) {
          return found;
        }
      }
    }

    stack.pop();
    state.set(node, 'visited');
    return null;
  };

  for (const node of nodes) {
    if (state.get(node) === undefined) {
      const found = dfs(node);
      if (found) {
        return found;
      }
    }
  }

  return [];
}

/**
 * Validates that a concept prerequisite graph is a DAG using Kahn's topological sort.
 */
export function validateConceptDag(
  conceptIds: readonly string[],
  edges: ReadonlyArray<ConceptPrerequisiteEdge>,
): DagValidationResult {
  const uniqueNodes = Array.from(new Set(conceptIds)).sort();
  const nodeSet = new Set(uniqueNodes);
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();

  for (const id of uniqueNodes) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }

  for (const edge of edges) {
    if (!nodeSet.has(edge.conceptId) || !nodeSet.has(edge.prerequisiteId)) {
      continue;
    }
    if (edge.conceptId === edge.prerequisiteId) {
      return { valid: false, cycle: [edge.conceptId, edge.conceptId] };
    }
    const dependents = adj.get(edge.prerequisiteId);
    if (dependents && !dependents.includes(edge.conceptId)) {
      dependents.push(edge.conceptId);
      inDegree.set(edge.conceptId, (inDegree.get(edge.conceptId) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const id of uniqueNodes) {
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }

  const order: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    order.push(current);
    const dependents = adj.get(current) ?? [];
    for (const dep of dependents) {
      const nextDeg = (inDegree.get(dep) ?? 0) - 1;
      inDegree.set(dep, nextDeg);
      if (nextDeg === 0) {
        queue.push(dep);
      }
    }
  }

  if (order.length !== uniqueNodes.length) {
    const cycle = findCyclePath(uniqueNodes, adj);
    return { valid: false, cycle };
  }

  return { valid: true, order };
}

/**
 * Validates that item-to-concept weights are non-empty, strictly positive, and sum to 1.0 (+/- 1e-6).
 */
export function validateItemConceptWeights(
  weights: ReadonlyArray<ItemConceptWeight>,
): WeightValidationResult {
  if (weights.length === 0) {
    return { valid: false, sum: 0, reason: 'Item must map to at least one concept.' };
  }

  const seenConcepts = new Set<string>();
  let sum = 0;

  for (const entry of weights) {
    if (seenConcepts.has(entry.conceptId)) {
      return {
        valid: false,
        sum,
        reason: `Duplicate concept weight mapping for ${entry.conceptId}.`,
      };
    }
    seenConcepts.add(entry.conceptId);

    if (!Number.isFinite(entry.weight) || entry.weight <= 0 || entry.weight > 1.0) {
      return {
        valid: false,
        sum,
        reason: `Concept weight for ${entry.conceptId} must be in (0, 1].`,
      };
    }
    sum += entry.weight;
  }

  if (Math.abs(sum - 1.0) > 1e-6) {
    return {
      valid: false,
      sum,
      reason: `Item concept weights must sum to 1.0 (got ${sum}).`,
    };
  }

  return { valid: true, sum };
}

/**
 * Verifies acyclic concept DAG and valid item concept weights before course version publication.
 */
export async function publishCourseVersionCheck(
  client: PoolClient,
  courseVersionId: string,
): Promise<{ readonly order: string[] }> {
  const conceptsRes = await client.query<{ concept_id: string }>(
    'SELECT concept_id FROM concepts WHERE course_version_id = $1::uuid ORDER BY concept_key ASC',
    [courseVersionId],
  );
  const conceptIds = conceptsRes.rows.map((r) => r.concept_id);

  const edgesRes = await client.query<{ concept_id: string; prerequisite_id: string }>(
    `SELECT concept_id, prerequisite_id
     FROM concept_prerequisites
     WHERE course_version_id = $1::uuid`,
    [courseVersionId],
  );
  const dagResult = validateConceptDag(
    conceptIds,
    edgesRes.rows.map((r) => ({ conceptId: r.concept_id, prerequisiteId: r.prerequisite_id })),
  );
  if (!dagResult.valid) {
    throw new HttpStatusError(
      422,
      'INVALID_CURRICULUM_GRAPH',
      `Concept prerequisite graph contains a cycle: ${dagResult.cycle.join(' -> ')}.`,
    );
  }

  const itemsRes = await client.query<{ item_id: string; item_code: string }>(
    `SELECT item_id, item_code
     FROM items
     WHERE course_version_id = $1::uuid AND mapping_status = 'approved'
     ORDER BY item_code ASC`,
    [courseVersionId],
  );

  if (itemsRes.rows.length > 0) {
    const weightsRes = await client.query<{
      item_id: string;
      concept_id: string;
      weight: number;
    }>(
      `SELECT ic.item_id, ic.concept_id, ic.weight
       FROM item_concepts ic
       JOIN items i ON i.item_id = ic.item_id
       WHERE i.course_version_id = $1::uuid AND i.mapping_status = 'approved'`,
      [courseVersionId],
    );

    const byItem = new Map<string, ItemConceptWeight[]>();
    for (const row of weightsRes.rows) {
      const list = byItem.get(row.item_id) ?? [];
      list.push({ conceptId: row.concept_id, weight: row.weight });
      byItem.set(row.item_id, list);
    }

    for (const item of itemsRes.rows) {
      const check = validateItemConceptWeights(byItem.get(item.item_id) ?? []);
      if (!check.valid) {
        throw new HttpStatusError(
          422,
          'INVALID_CURRICULUM_GRAPH',
          `Item ${item.item_code} has invalid concept weights: ${check.reason ?? 'invalid sum'}.`,
        );
      }
    }
  }

  return { order: dagResult.order };
}
