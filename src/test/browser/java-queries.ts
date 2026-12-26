import type { JavaDocumentEdit, JavaInspection, JavaQueryPurpose } from '@/shared/types';
import type { JavaBrowsePurpose, JavaBrowse, JavaAssistance, JavaAssistPurpose } from '@/shared/types';

import { pathBelongsToRoot, normalizeFsPath } from '@/shared/lib/paths';
import { AppError } from '@/shared/lib/errors';

/** Browser fixtures supply explicit projections; native tests own JDT correctness. */
export function createJavaQueryPreview(readSources: (label: string) => Map<string, string>) {
  const projects = new Map<string, { revision: number; files: Map<string, { source: string; version: number }> }>();
  const facts = new Map<string, JavaInspection>();
  const catalog = new Map<string, Partial<JavaBrowse>>();
  const assists = new Map<string, JavaAssistance>();
  return {
    facts,
    assists,
    catalog,
    source: (label: string, file: string) => projects.get(label)?.files.get(file)?.source,
    release: (label: string) => projects.delete(label),
    invoke(
      label: string,
      action: {
        kind: string;
        documents?: JavaDocumentEdit[];
        source?: string;
        paths?: string[];
        retained?: string[];
        file?: string;
        offset?: number;
        purpose?: JavaQueryPurpose | JavaAssistPurpose | JavaBrowsePurpose;
        query?: string;
        name?: string;
        revision?: number;
      },
    ) {
      if (action.kind === 'close') {
        projects.delete(label);
        return;
      }
      if (action.kind === 'start') {
        const files = new Map([...readSources(label)].map(([file, source]) => [file, { source, version: 1 }]));
        projects.set(label, { revision: 1, files });
        return;
      }
      const project = projects.get(label)!;
      if (action.kind === 'refreshSources' || action.kind === 'configure') {
        const sources = readSources(label),
          retained = new Set(action.retained?.map(normalizeFsPath));
        for (const path of new Set([...project.files.keys(), ...sources.keys()])) {
          if (action.paths && !action.paths.some((root) => pathBelongsToRoot(path, root))) continue;
          if (retained.has(normalizeFsPath(path))) continue;
          const source = sources.get(path),
            previous = project.files.get(path);
          if (source === undefined) project.files.delete(path);
          else if (!previous || (action.kind === 'refreshSources' && source !== previous.source))
            project.files.set(path, { source, version: (previous?.version ?? 0) + 1 });
        }
        project.revision++;
        return;
      }
      if (action.kind === 'browse') {
        const key = [action.purpose, action.name, action.query, action.offset].join(':');
        const result: JavaBrowse = {
          purpose: action.purpose as JavaBrowsePurpose,
          project: label,
          total: 0,
          entries: [],
          parents: [],
          locations: [],
          declaration: null,
          ...catalog.get(key),
          revision: project.revision,
        };
        return { result };
      }
      if (action.kind === 'assist') {
        if (action.purpose === 'validate' && action.revision !== project.revision) throw Error('Project revision is stale');
        return {
          result: {
            assistance: true,
            purpose: action.purpose,
            project: label,
            file: action.file,
            version: project.files.get(action.file!)?.version ?? 1,
            argument: 0,
            candidates: [],
            files: [],
            choices: [],
            conflicts: [],
            ...assists.get(action.file! + ':' + action.purpose),
            revision: project.revision,
          },
        };
      }
      if (action.kind === 'sync') {
        for (const document of action.documents!) {
          const previous = project.files.get(document.previousFile ?? document.file);
          let source = document.source;
          if (source === null) {
            const parts = [];
            let offset = 0;
            for (const edit of document.edits) {
              parts.push(previous!.source.slice(offset, edit.from), edit.text);
              offset = edit.to;
            }
            source = parts.join('') + previous!.source.slice(offset);
          }
          if (document.previousFile) project.files.delete(document.previousFile);
          project.files.set(document.file, { source, version: document.version });
        }
        project.revision++;
        return;
      }
      const file = action.file!,
        document = project.files.get(file),
        fixture = facts.get(file);
      const result: JavaInspection = {
        purpose: action.purpose as JavaQueryPurpose,
        project: label,
        revision: project.revision,
        file,
        version: document?.version ?? 1,
        source: null,
        origin: null,
        binding: null,
        diagnostics: [],
        outline: [],
        locations: [],
        ...fixture,
      };
      result.purpose = action.purpose as JavaQueryPurpose;
      result.source = null;
      result.revision = project.revision;
      result.version = document?.version ?? 1;
      if (action.source !== undefined) {
        result.archiveKind = 'script';
        result.origin = file;
      } else if (!document && !fixture) throw new AppError('Source unavailable', { code: 'engine.source_unavailable' });
      if (action.purpose === 'diagnostics') {
        result.inspectedFiles = project.files.size;
        result.diagnostics = [...project.files.keys()].flatMap((path) => facts.get(path)?.diagnostics ?? []);
      }
      if (action.purpose === 'source') result.source = action.source ?? document?.source ?? fixture?.source ?? null;
      if (action.purpose === 'hover') result.locations = [];
      return { result };
    },
  };
}
