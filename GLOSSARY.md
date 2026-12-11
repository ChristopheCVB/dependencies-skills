# Dependency skills

This context keeps the agent skills a project vendors aligned with the package
versions and Git commits selected for its dependencies.

## Language

### Package selection

**Selected project**:
The root package or a workspace chosen to supply **Direct Dependencies**.
_Avoid_: Selected repository

**Direct dependency**:
A package declared by a **Selected project** under the name used in that
project's dependency list. For an alias, this is the alias name.

**Locked dependency**:
The package and exact version selected by the package lockfile for a **Direct
Dependency**. For a Git dependency, it also identifies the repository and
commit.
_Avoid_: Installed package, version range

**Installed package**:
The package available to a **Selected project** for a **Direct Dependency**.
An optional dependency can have a **Locked Dependency** with no installed
package.

### Skill selection and tracking

**Skill mapping**:
The association between one **Direct Dependency** name and one skill name.
_Avoid_: Dependency declaration

**Skill source**:
The Git repository that provides the skill named in a **Skill Mapping**. It can
be the repository of the **Locked Dependency** or a separately configured
repository.

**Skill revision**:
The named skill at a specific commit in its **Skill Source**, selected from the
version or Git commit of the **Locked Dependency**.
_Avoid_: Package version, Git tag

**Bundled skill**:
A skill shipped inside the **Installed Package**.

**Vendored skill**:
A copy of a **Skill Revision** kept in the consuming repository with a record of
its origin in the skills lockfile.
_Avoid_: Bundled skill

**Skill drift**:
A discrepancy between the expected **Skill Revision** and the consuming
repository's skill files or their skills lockfile record, including a missing
copy or record.
_Avoid_: Dependency resolution failure
