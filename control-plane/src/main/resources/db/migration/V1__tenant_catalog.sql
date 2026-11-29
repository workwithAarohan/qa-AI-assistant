CREATE TABLE app_users (
    id uuid PRIMARY KEY, issuer text NOT NULL, subject text NOT NULL,
    display_name text NOT NULL, active boolean NOT NULL DEFAULT true,
    UNIQUE (issuer, subject)
);
CREATE TABLE organizations (
    id uuid PRIMARY KEY, name text NOT NULL CHECK (length(trim(name)) > 0),
    active boolean NOT NULL DEFAULT true, revision bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE organization_memberships (
    organization_id uuid NOT NULL REFERENCES organizations(id),
    user_id uuid NOT NULL REFERENCES app_users(id),
    role text NOT NULL CHECK (role IN ('OWNER','ADMINISTRATOR','MEMBER','BILLING_ADMINISTRATOR')),
    active boolean NOT NULL DEFAULT true,
    PRIMARY KEY (organization_id, user_id)
);
CREATE TABLE teams (
    organization_id uuid NOT NULL REFERENCES organizations(id), id uuid NOT NULL,
    name text NOT NULL, PRIMARY KEY (organization_id, id)
);
CREATE TABLE team_memberships (
    organization_id uuid NOT NULL, team_id uuid NOT NULL, user_id uuid NOT NULL,
    PRIMARY KEY (organization_id, team_id, user_id),
    FOREIGN KEY (organization_id, team_id) REFERENCES teams(organization_id, id),
    FOREIGN KEY (organization_id, user_id) REFERENCES organization_memberships(organization_id, user_id)
);
CREATE TABLE projects (
    organization_id uuid NOT NULL REFERENCES organizations(id), id uuid NOT NULL,
    name text NOT NULL, revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (organization_id, id)
);
CREATE TABLE project_role_bindings (
    organization_id uuid NOT NULL, project_id uuid NOT NULL, id uuid NOT NULL,
    user_id uuid, team_id uuid,
    role text NOT NULL CHECK (role IN ('VIEWER','AUTHOR','EXECUTOR','REVIEWER','ADMINISTRATOR')),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
    FOREIGN KEY (organization_id, user_id) REFERENCES organization_memberships(organization_id, user_id),
    FOREIGN KEY (organization_id, team_id) REFERENCES teams(organization_id, id),
    CHECK ((user_id IS NOT NULL)::int + (team_id IS NOT NULL)::int = 1),
    UNIQUE (organization_id, project_id, user_id, role),
    UNIQUE (organization_id, project_id, team_id, role)
);
CREATE TABLE applications (
    organization_id uuid NOT NULL, project_id uuid NOT NULL, id uuid NOT NULL,
    name text NOT NULL, revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (organization_id, project_id, id),
    FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE TABLE environments (
    organization_id uuid NOT NULL, project_id uuid NOT NULL, application_id uuid NOT NULL, id uuid NOT NULL,
    name text NOT NULL,
    classification text NOT NULL CHECK (classification IN ('DEVELOPMENT','STAGING','PRODUCTION')),
    revision bigint NOT NULL DEFAULT 1,
    PRIMARY KEY (organization_id, project_id, application_id, id),
    FOREIGN KEY (organization_id, project_id, application_id) REFERENCES applications(organization_id, project_id, id)
);
CREATE TABLE environment_grants (
    organization_id uuid NOT NULL, project_id uuid NOT NULL, application_id uuid NOT NULL, environment_id uuid NOT NULL,
    id uuid NOT NULL, user_id uuid, team_id uuid,
    permission text NOT NULL CHECK (permission IN ('RUN_REQUEST','RUN_CANCEL_OWN','RUN_CANCEL_ANY','ENVIRONMENT_CONFIGURE')),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, project_id, application_id, environment_id)
        REFERENCES environments(organization_id, project_id, application_id, id),
    FOREIGN KEY (organization_id, user_id) REFERENCES organization_memberships(organization_id, user_id),
    FOREIGN KEY (organization_id, team_id) REFERENCES teams(organization_id, id),
    CHECK ((user_id IS NOT NULL)::int + (team_id IS NOT NULL)::int = 1)
);
CREATE INDEX memberships_by_user ON organization_memberships(user_id);
CREATE INDEX teams_by_user ON team_memberships(organization_id, user_id);
CREATE INDEX bindings_by_project ON project_role_bindings(organization_id, project_id);

CREATE FUNCTION aegis_user_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('aegis.user_id', true), '')::uuid $$;
CREATE FUNCTION aegis_organization_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('aegis.organization_id', true), '')::uuid $$;

ALTER TABLE app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_users FORCE ROW LEVEL SECURITY;
CREATE POLICY own_identity ON app_users FOR SELECT USING (
    issuer = current_setting('aegis.issuer', true) AND subject = current_setting('aegis.subject', true)
);
ALTER TABLE organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY own_memberships ON organization_memberships FOR SELECT USING (user_id = aegis_user_id());
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY member_organizations ON organizations FOR SELECT USING (
    active AND EXISTS (SELECT 1 FROM organization_memberships m
      WHERE m.organization_id = organizations.id AND m.user_id = aegis_user_id() AND m.active)
);

CREATE FUNCTION aegis_member(org uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT org = aegis_organization_id() AND EXISTS (
      SELECT 1 FROM organization_memberships m JOIN organizations o ON o.id = m.organization_id
      WHERE m.organization_id = org AND m.user_id = aegis_user_id() AND m.active AND o.active
    )
$$;
ALTER TABLE teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE teams FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_teams ON teams FOR SELECT USING (aegis_member(organization_id));
ALTER TABLE team_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY own_teams ON team_memberships FOR SELECT USING (aegis_member(organization_id) AND user_id = aegis_user_id());
ALTER TABLE project_role_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_role_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY own_bindings ON project_role_bindings FOR SELECT USING (
    aegis_member(organization_id) AND (user_id = aegis_user_id() OR team_id IN (
      SELECT team_id FROM team_memberships WHERE organization_id = project_role_bindings.organization_id
      AND user_id = aegis_user_id()
    ))
);
CREATE FUNCTION aegis_project_access(org uuid, project uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT aegis_member(org) AND EXISTS (
      SELECT 1 FROM project_role_bindings b WHERE b.organization_id = org AND b.project_id = project
    )
$$;
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
CREATE POLICY project_access ON projects FOR SELECT USING (aegis_project_access(organization_id, id));
ALTER TABLE applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE applications FORCE ROW LEVEL SECURITY;
CREATE POLICY application_access ON applications FOR SELECT USING (aegis_project_access(organization_id, project_id));
ALTER TABLE environments ENABLE ROW LEVEL SECURITY;
ALTER TABLE environments FORCE ROW LEVEL SECURITY;
CREATE POLICY environment_access ON environments FOR SELECT USING (aegis_project_access(organization_id, project_id));
ALTER TABLE environment_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE environment_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY own_environment_grants ON environment_grants FOR SELECT USING (
    aegis_project_access(organization_id, project_id) AND (user_id = aegis_user_id() OR team_id IN (
      SELECT team_id FROM team_memberships WHERE organization_id = environment_grants.organization_id
      AND user_id = aegis_user_id()
    ))
);

-- Runtime has read-only access in this slice. No implicit write policies or schema ownership.
GRANT USAGE ON SCHEMA public TO aegis_runtime;
GRANT SELECT ON app_users, organizations, organization_memberships, teams, team_memberships,
    projects, project_role_bindings, applications, environments, environment_grants TO aegis_runtime;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
