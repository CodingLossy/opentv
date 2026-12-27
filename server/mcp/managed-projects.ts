import path from 'node:path';
import { requireProjectsLocation } from '../projects/location.ts';

export interface ManagedProjects {
  // Keep the install-time snapshot for older readers. Only explicit installs pin it.
  projectsDir: string;
  projectsDirMode?: 'explicit' | 'dynamic';
}

export function managedProjects(
  env: NodeJS.ProcessEnv,
  options: { projectsDir?: string; home?: string },
  previous?: Partial<ManagedProjects> | null,
): ManagedProjects {
  // Unmarked legacy snapshots do not prove that the caller requested a fixed root.
  const saved = previous?.projectsDirMode === 'explicit' && typeof previous.projectsDir === 'string' &&
    path.isAbsolute(previous.projectsDir) ? previous.projectsDir : undefined;
  const { dir, source } = requireProjectsLocation(env, {
    projectsRoot: options.projectsDir ?? saved, configHome: options.home,
  });
  return { projectsDir: dir, projectsDirMode: source === 'explicit' ? 'explicit' : 'dynamic' };
}

// When matching old launchers for cleanup, unmarked snapshots were always embedded.
export function launcherProjectsDir(state: Partial<ManagedProjects>) {
  return state.projectsDirMode === 'dynamic' ? undefined : state.projectsDir;
}
