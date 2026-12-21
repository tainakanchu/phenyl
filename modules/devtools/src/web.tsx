import { usePhenylDevtools } from "./react.js";
import { actionTypeOf } from "./redux-devtools.js";
import type { SyncRecorder, TimelineEntry } from "./recorder.js";

export type PhenylDevtoolsPanelProps = {
  recorder: SyncRecorder;
  /** How many recent events are listed (newest first). Default 50. */
  maxEvents?: number;
};

const mono = { fontFamily: "monospace", fontSize: 12 } as const;
const cell = { padding: "2px 6px", textAlign: "left" as const };

/**
 * A minimal web panel (react-dom only; for React Native, build a screen
 * with `usePhenylDevtools`): the sync state of each followed entity and
 * the recent events of a recorder (with `includeData`, the origin and head
 * of each entity too). Unstyled apart from a monospace font.
 */
export function PhenylDevtoolsPanel({
  recorder,
  maxEvents = 50,
}: PhenylDevtoolsPanelProps) {
  const { events, entities, clear } = usePhenylDevtools(recorder);
  const recent = events.slice(-maxEvents).reverse();
  return (
    <section style={mono} aria-label="Phenyl DevTools">
      <h2 style={{ fontSize: 14 }}>Entities</h2>
      <table>
        <thead>
          <tr>
            {[
              "entity",
              "id",
              "versionId",
              "commits",
              "unreached",
              "in flight",
              "unknown",
              "conflicts",
              ...(recorder.includeData ? ["origin / head"] : []),
            ].map((title) => (
              <th key={title} style={cell}>
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {entities.map((entity) => (
            <tr key={`${entity.entityName}/${entity.id}`}>
              <td style={cell}>{entity.entityName}</td>
              <td style={cell}>{entity.id}</td>
              <td style={cell}>{entity.versionId ?? "-"}</td>
              <td style={cell}>{entity.commitCount}</td>
              <td style={cell}>
                {entity.unreachedCommitCounts.join(", ") || "-"}
              </td>
              <td style={cell}>{entity.inFlight ? "yes" : "-"}</td>
              <td style={cell}>
                {entity.unknownBlocks.length > 0
                  ? entity.unknownBlocks.map((b) => b.kind).join(", ")
                  : "-"}
              </td>
              <td style={cell}>{entity.conflicts.join(", ") || "-"}</td>
              {recorder.includeData && (
                <td style={cell}>
                  <details>
                    <summary>data</summary>
                    <pre>
                      {JSON.stringify(
                        { origin: entity.origin, head: entity.head },
                        null,
                        2
                      )}
                    </pre>
                  </details>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <h2 style={{ fontSize: 14 }}>
        Events ({events.length}){" "}
        <button type="button" onClick={clear}>
          clear
        </button>
      </h2>
      <ol reversed style={{ paddingLeft: 24 }}>
        {recent.map((entry) => (
          <li key={entry.seq}>
            {actionTypeOf(entry).slice("phenyl/devtools/".length)}{" "}
            {describe(entry)}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** A one-line summary of an entry. */
function describe(entry: TimelineEntry): string {
  const parts: string[] = [];
  if ("entityName" in entry && entry.entityName !== undefined) {
    parts.push(`${entry.entityName}/${"id" in entry ? entry.id : ""}`);
  }
  if (entry.type === "sync") {
    parts.push(`${entry.event.entityName}/${entry.event.id}`);
  }
  if ("tag" in entry && entry.tag !== undefined) parts.push(`tag=${entry.tag}`);
  if (entry.type === "request" && entry.ok === false && entry.error) {
    const e = entry.error as { type?: string; kind?: string; message?: string };
    parts.push(
      `error=${[e.type, e.kind, e.message].filter(Boolean).join(" ")}`
    );
  }
  if (entry.type === "outcome") parts.push(entry.status);
  if (entry.type === "transaction") {
    const entities = new Set(
      entry.commits.map((c) => `${c.entityName}/${c.id}`)
    );
    parts.push(
      entry.phase,
      `${entry.commits.length} commits on ${[...entities].join(", ")}`
    );
    if (entry.reason) parts.push(`reason=${entry.reason}`);
  }
  if (entry.durationMs !== undefined) parts.push(`${entry.durationMs}ms`);
  if (entry.waitedMs !== undefined) parts.push(`waited ${entry.waitedMs}ms`);
  return parts.join(" ");
}
