import { mkdir, readFile, realpath } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

export const shellSetup = new URL('./windows-shell.ps1', import.meta.url);

// Only the acceptance processes disable automatic discovery. A missing import must fail in tests.
export async function shellPrelude() {
  return "$PSModuleAutoLoadingPreference = 'None';. {\n" + (await readFile(shellSetup, 'utf8')) + '\n}';
}

// Windows PowerShell resolves known folders from the profile and builds its module search
// path from machine directories. A sparse environment can fall back to the actual user
// or leave literal %ProgramFiles% entries. Never inherit the runner's whole environment.
/** @param {string} root @param {string} shell */
export async function windowsShellEnvironment(root, shell) {
  const home = join(await realpath(root), 'home');
  const local = join(home, 'AppData', 'Local');
  const roaming = join(home, 'AppData', 'Roaming');
  const temp = join(local, 'Temp');
  await Promise.all([mkdir(temp, { recursive: true }), mkdir(roaming, { recursive: true })]);
  const { SystemRoot, SystemDrive, ProgramFiles, ProgramData } = process.env;
  if (!SystemRoot || !ProgramFiles) throw Error('Windows shell requires SystemRoot and ProgramFiles');
  const system = join(SystemRoot, 'System32');
  return {
    SystemRoot,
    SystemDrive,
    WINDIR: SystemRoot,
    ProgramFiles,
    ProgramData,
    ComSpec: join(system, 'cmd.exe'),
    PATH: [shell, system, SystemRoot].join(delimiter),
    PSModulePath: join(shell, 'Modules'),
    HOME: home,
    USERPROFILE: home,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    TEMP: temp,
    TMP: temp,
  };
}
