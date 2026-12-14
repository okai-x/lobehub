import { useToolStore } from '@/store/tool';
import { agentSkillsSelectors } from '@/store/tool/selectors';
import {
  AGENT_SKILL_LIST_KEY,
  type AgentSkillListItem,
} from '@/store/tool/slices/agentSkills/projection';

import { isMarketCatalogSkill } from './github/githubInstalled';

export interface LocalInstalledSkillState {
  localSkill: AgentSkillListItem | undefined;
  /** True while the installed skills library is still resolving on a cold load or revalidation. */
  pending: boolean;
}

/**
 * Hydrates the installed skills library and resolves the local skill when
 * `identifier` belongs to a GitHub-imported or custom skill rather than the
 * official LobeHub Market catalog.
 */
export const useLocalInstalledSkill = (identifier: string): LocalInstalledSkillState => {
  const useFetchAgentSkills = useToolStore((s) => s.useFetchAgentSkills);
  const { error, isLoading, isValidating } = useFetchAgentSkills(true);
  const isSynced = useToolStore(agentSkillsSelectors.isAgentSkillListSynced);
  const hasReplicaEntry = useToolStore(
    (s) => s.agentSkillListReplica?.entries[AGENT_SKILL_LIST_KEY] !== undefined,
  );
  const installedSkill = useToolStore(agentSkillsSelectors.getAgentSkillByIdentifier(identifier));

  if (installedSkill) {
    return {
      localSkill: isMarketCatalogSkill(installedSkill) ? undefined : installedSkill,
      pending: false,
    };
  }

  return {
    localSkill: undefined,
    pending: !isSynced && !error && Boolean(isLoading || isValidating || !hasReplicaEntry),
  };
};
