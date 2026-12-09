/**
 * Role-based access to organization records, decided in code before any query runs. The language
 * model never decides whose record is read: the person is identified by their login session, and
 * another employee's record is only read when this policy allows it.
 *
 * Scopes, from narrowest to widest:
 *   self        the person's own record (every role that has any access gets this)
 *   team        records of people who report to them (relations.team query)
 *   department  records of people in their department (relations.department query)
 *   all         anyone's record
 * A role missing from a dataset's `access` map has no access to it. A dataset with no `access` map
 * at all is self-only for everyone, so forgetting the map never opens data up.
 */

const lower = (value) => String(value ?? '').trim().toLowerCase();

/** The chatbot role ("employee", "manager", "hr", ...) for the role stored in the organization database. */
export function mapOrgRole(orgRole, roles) {
  const key = lower(orgRole);
  if (key && roles?.map && Object.hasOwn(roles.map, key)) return roles.map[key];
  if (key && roles?.map && Object.values(roles.map).includes(key)) return key; // already a chatbot role
  return roles?.default || 'employee';
}

export function scopesFor(dataset, appRole) {
  if (!dataset.access) return ['self'];
  return dataset.access[lower(appRole)] ?? dataset.access['*'] ?? [];
}

export const sameEmployee = (a, b) =>
  a != null && b != null && lower(a) === lower(b) && lower(a) !== '';

/**
 * @param {{ viewer: { employeeId, appRole }, targetEmployeeId: string, dataset: object,
 *           checkRelation: (kind: 'team'|'department') => Promise<boolean> }} args
 * @returns {Promise<{ allowed: boolean, scope?: string, reason?: string }>}
 */
export async function authorize({ viewer, targetEmployeeId, dataset, checkRelation }) {
  const scopes = scopesFor(dataset, viewer.appRole);
  const label = dataset.label.toLowerCase();
  if (!scopes.length)
    return { allowed: false, reason: `Your role (${viewer.appRole}) does not have access to ${label}.` };
  if (sameEmployee(targetEmployeeId, viewer.employeeId)) return { allowed: true, scope: 'self' };
  if (scopes.includes('all')) return { allowed: true, scope: 'all' };
  for (const kind of ['team', 'department'])
    if (scopes.includes(kind) && (await checkRelation(kind))) return { allowed: true, scope: kind };
  const widest = scopes.includes('department')
    ? 'your own and your department’s'
    : scopes.includes('team')
      ? 'your own and your team’s'
      : 'only your own';
  return { allowed: false, reason: `You can view ${widest} ${label}, not employee ${targetEmployeeId}’s.` };
}
