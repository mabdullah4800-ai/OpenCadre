/** Which announced paths name the same file, or a file and a folder that contains it.
 *
 * Agents write one file in many ways: "./src/a.ts", "src\a.ts", or the full path in their own checkout. The hub knows
 * neither their operating system nor their folder, so:
 * - separators, "./", doubled and trailing slashes, and letter case are ignored (two files that differ only by case are
 *   far rarer than one file on Windows or macOS written two ways, and the warning is advisory);
 * - a full path is compared with a path from the repo root by its last parts, only between two agents known to share a
 *   project, and only on two parts or more: "README.md" or "src" alone says too little;
 * - two full paths are compared as written: the same file in two worktrees can't be told from two files here. That is
 *   why set_status asks for paths from the repo root.
 *
 * An index, not a comparison of two paths: the roster checks every online agent's files against every other's on each
 * read, and nothing limits how many files an agent lists. */
export interface Claims {
  files: string[];
  project?: string | null;
}
interface Hit {
  owner: number;
  project: string | null | undefined;
}

/** A path deeper than this is only matched exactly, because a full path's keys grow with the square of its depth. */
const MAX_PARTS = 16;

function normalize(path: string): string {
  const p = path.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "").toLowerCase();
  // Git Bash writes C:\repo as /c/repo.
  return p === "." ? "" : p.replace(/^\/([a-z])(?=\/)/, "$1:");
}
const isFull = (p: string): boolean => p.startsWith("/") || /^[a-z]:/.test(p);

/** The folders that contain `p`, each at least `min` parts long. */
function foldersOf(p: string, min = 1): string[] {
  const parts = p.split("/");
  if (parts.length > MAX_PARTS) return [];
  const folders: string[] = [];
  for (let n = min; n < parts.length; n++) {
    const folder = parts.slice(0, n).join("/");
    if (folder) folders.push(folder);
  }
  return folders;
}

/** What a full path could be called from a repo root: its endings of two parts or more, without the drive or "/". */
function endingsOf(p: string): string[] {
  const parts = p.split("/").slice(1);
  if (parts.length > MAX_PARTS) return [];
  return parts.slice(0, -1).map((_, i) => parts.slice(i).join("/"));
}

function add(map: Map<string, Hit[]>, key: string, hit: Hit): void {
  const hits = map.get(key);
  if (!hits) map.set(key, [hit]);
  else if (hits[hits.length - 1].owner !== hit.owner) hits.push(hit); // owners are added in order
}

export class PathIndex {
  /** Paths as claimed, and the folders they are in. */
  private readonly named = new Map<string, Hit[]>();
  private readonly inside = new Map<string, Hit[]>();
  /** The same for the endings of full paths. */
  private readonly endingNamed = new Map<string, Hit[]>();
  private readonly endingInside = new Map<string, Hit[]>();

  constructor(claims: Claims[]) {
    claims.forEach(({ files, project }, owner) => {
      const hit = { owner, project };
      for (const p of new Set(files.map(normalize))) {
        if (!p) continue;
        add(this.named, p, hit);
        for (const folder of foldersOf(p)) add(this.inside, folder, hit);
        if (!project || !isFull(p)) continue;
        for (const ending of endingsOf(p)) {
          add(this.endingNamed, ending, hit);
          for (const folder of foldersOf(ending, 2)) add(this.endingInside, folder, hit);
        }
      }
    });
  }

  /** The positions in `claims` that share `file`, for an agent in `project`. The caller's own position is included. */
  owners(file: string, project?: string | null): Set<number> {
    const found = new Set<number>();
    const p = normalize(file);
    if (!p) return found;
    const look = (map: Map<string, Hit[]>, key: string, sameProject = false) => {
      for (const hit of map.get(key) ?? []) if (!sameProject || hit.project === project) found.add(hit.owner);
    };
    look(this.named, p);
    look(this.inside, p);
    for (const folder of foldersOf(p)) look(this.named, folder);
    if (!project) return found;
    if (isFull(p)) {
      // An ending never starts with "/" or a drive, so these only find paths from a repo root.
      for (const ending of endingsOf(p)) {
        look(this.named, ending, true);
        look(this.inside, ending, true);
        for (const folder of foldersOf(ending, 2)) look(this.named, folder, true);
      }
    } else {
      look(this.endingNamed, p, true);
      look(this.endingInside, p, true);
      for (const folder of foldersOf(p, 2)) look(this.endingNamed, folder, true);
    }
    return found;
  }
}
