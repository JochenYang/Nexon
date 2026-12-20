"use client";

/**
 * A commit lane graph: one row per commit, a node on its lane, and edges to its parents.
 * Lanes are assigned first-come and reused when a branch ends, so the drawing stays compact
 * without a graph library. The graph is read-only; commit details stay in the row text.
 */

import { useMemo } from "react";

export interface GraphCommit {
  hash: string;
  parents: string[];
  refs: string[];
  subject: string;
  author: string;
  time: number;
}

const ROW = 30;
const LANE = 16;
const LEFT = 12;
const LABEL = 190;

interface Edge { from: number; to: number; fromLane: number; toLane: number; }

function layout(commits: GraphCommit[]): { edges: Edge[]; lanes: number[]; width: number } {
  const index = new Map(commits.map((commit, at) => [commit.hash, at]));
  const active: Array<string | null> = [];
  const lanes: number[] = [];
  const edges: Edge[] = [];
  const freeLane = (): number => {
    const at = active.findIndex((hash) => hash === null);
    return at >= 0 ? at : active.length;
  };
  commits.forEach((commit, at) => {
    let lane = active.indexOf(commit.hash);
    if (lane < 0) lane = freeLane();
    active[lane] = null;
    lanes.push(lane);
    commit.parents.forEach((parent, parentAt) => {
      let target = active.indexOf(parent);
      if (target < 0) target = parentAt === 0 ? lane : freeLane();
      active[target] = parent;
      const to = index.get(parent);
      if (to !== undefined) edges.push({ from: at, to, fromLane: lane, toLane: target });
    });
  });
  return { edges, lanes, width: Math.max(1, active.length) * LANE + LEFT * 2 };
}

function short(hash: string): string {
  return hash.slice(0, 7);
}

export function GitCommitGraph({ commits }: { commits: GraphCommit[] }) {
  const drawing = useMemo(() => layout(commits), [commits]);
  const height = commits.length * ROW;
  return (
    <div className="min-h-0 flex-1 overflow-auto" data-testid="git-commit-graph">
      <svg
        width={Math.max(drawing.width + LABEL, 320)}
        height={height}
        role="img"
        aria-label="Commit graph"
        className="block min-w-full"
      >
        {drawing.edges.map((edge, key) => {
          const x1 = LEFT + edge.fromLane * LANE + 4;
          const x2 = LEFT + edge.toLane * LANE + 4;
          const y1 = edge.from * ROW + 10;
          const y2 = edge.to * ROW + 20;
          const mid = (y1 + y2) / 2;
          return (
            <path
              key={key}
              d={`M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5}
              className="text-muted-foreground/70"
            />
          );
        })}
        {commits.map((commit, at) => {
          const x = LEFT + drawing.lanes[at]! * LANE + 4;
          const y = at * ROW + 10;
          const refs = commit.refs.filter((ref) => ref !== "HEAD");
          return (
            <g key={commit.hash}>
              <circle cx={x} cy={y} r={4} className="fill-primary" />
              <text x={drawing.width + 6} y={y + 4} className="fill-muted-foreground font-mono text-[11px]">
                {short(commit.hash)}
              </text>
              {refs.slice(0, 2).map((ref, refAt) => (
                <text
                  key={ref}
                  x={drawing.width + 56 + refAt * 78}
                  y={y + 4}
                  className="fill-primary font-medium text-[11px]"
                >
                  {ref.replace("refs/heads/", "").replace("refs/tags/", "tag: ")}
                </text>
              ))}
              <text x={drawing.width + 56 + Math.min(refs.length, 2) * 78} y={y + 4} className="fill-foreground text-[11px]">
                {commit.subject}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
