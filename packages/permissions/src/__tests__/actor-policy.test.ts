import { describe, expect, it } from 'vitest';

import { Role } from '@localehub/contracts';
import { assertHumanConfiguration, type ActorContext } from '../index';

const actor = (kind: ActorContext['kind']): ActorContext => ({
  kind,
  userId: 'user-1',
  organizationId: 'org-1',
  // The strongest possible role: the check must be about the actor, not about what they could do.
  orgRole: Role.ORG_OWNER,
  projectRoles: { 'project-1': Role.PROJECT_MANAGER },
  scopes: [],
});

describe('project configuration is a human decision', () => {
  it('lets a person through, because roles govern interactive sessions', () => {
    expect(() => assertHumanConfiguration(actor('user'), '修改项目')).not.toThrow();
  });

  it('refuses an agent even when its token carries a manager role', () => {
    expect(() => assertHumanConfiguration(actor('mcp'), '修改项目')).toThrowError(/不能修改项目配置/);
    expect(() => assertHumanConfiguration(actor('system'), '修改项目')).toThrowError(/不能修改项目配置/);
  });
});
