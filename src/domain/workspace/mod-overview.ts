import type { ProjectManifest, CsvTableKey } from '@/shared/types';
import { gameCoreDirectoryPath } from '@/shared/lib/paths';
import { cell, formatModVersion, MODULE_LABELS } from '@/shared/lib/starsector';
import { isCoreProjectManifest } from './project-kind';

export interface WorkspaceModOverviewBreakdownItem {
  label: string;
  count: number;
  category: 'table' | 'config';
}

export interface WorkspaceModOverviewModel {
  isCore: boolean;
  modName: string;
  modVersion: string;
  modRootText: string;
  coreAvailable: boolean;
  coreResourceText: string;
  tableTotal: number;
  configTotal: number;
  breakdown: WorkspaceModOverviewBreakdownItem[];
}

const OVERVIEW_TABLE_KEYS: CsvTableKey[] = ['ships', 'weapons', 'wings', 'hullmods', 'shipSystems', 'industries', 'skills'];

export function buildWorkspaceModOverview(manifest: ProjectManifest | null | undefined): WorkspaceModOverviewModel {
  const isCore = isCoreProjectManifest(manifest);
  const breakdown = manifest ? overviewBreakdown(manifest) : [];
  return {
    isCore,
    modName: isCore ? 'Core 概览' : cell(manifest?.modInfo?.name) || 'Mod 概览',
    modVersion: isCore ? '' : formatModVersion(manifest?.modInfo?.version),
    modRootText: manifest?.modRoot || '未加载',
    coreAvailable: Boolean(manifest?.coreAvailable),
    coreResourceText: coreResourceText(manifest),
    tableTotal: totalByCategory(breakdown, 'table'),
    configTotal: totalByCategory(breakdown, 'config'),
    breakdown,
  };
}

function overviewBreakdown(manifest: ProjectManifest): WorkspaceModOverviewBreakdownItem[] {
  return [
    ...OVERVIEW_TABLE_KEYS.map((key) => ({
      label: MODULE_LABELS[key],
      count: manifest.tableEntitySummaries[key],
      category: 'table' as const,
    })),
    { label: '舰船皮肤', count: manifest.entitySummaries.skins, category: 'config' },
    { label: '装配', count: manifest.entitySummaries.variants, category: 'config' },
    { label: '势力', count: manifest.entitySummaries.factions, category: 'config' },
    { label: '战役', count: manifest.entitySummaries.missions, category: 'config' },
  ];
}

function coreResourceText(manifest: ProjectManifest | null | undefined): string {
  if (!manifest) return 'Mod 尚未加载';
  if (!manifest.starsectorRoot) return '未找到游戏目录，请在设置中指定 "Starsector 安装路径"。';
  const path = gameCoreDirectoryPath(manifest.starsectorRoot);
  return manifest.coreAvailable ? path : `找不到 ${path}，无法读取原版资源。请检查设置中的安装路径。`;
}

function totalByCategory(items: WorkspaceModOverviewBreakdownItem[], category: WorkspaceModOverviewBreakdownItem['category']): number {
  return items.filter((item) => item.category === category).reduce((sum, item) => sum + item.count, 0);
}
