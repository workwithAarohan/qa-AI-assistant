CREATE TABLE knowledge_documents(
 organization_id uuid NOT NULL, project_id uuid NOT NULL, application_id uuid NOT NULL,
 id uuid NOT NULL, title text NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
 document_type text NOT NULL CHECK(document_type IN('REQUIREMENT','GUIDE','RUNBOOK','NOTE')),
 state text NOT NULL DEFAULT 'DRAFT' CHECK(state IN('DRAFT','IN_REVIEW','APPROVED','ARCHIVED')),
 owner_id uuid NOT NULL, current_version bigint NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,project_id,application_id) REFERENCES applications(organization_id,project_id,id),
 FOREIGN KEY(organization_id,owner_id) REFERENCES organization_memberships(organization_id,user_id)
);
CREATE TABLE knowledge_versions(
 organization_id uuid NOT NULL, project_id uuid NOT NULL, application_id uuid NOT NULL,
 document_id uuid NOT NULL, version bigint NOT NULL, id uuid NOT NULL,
 content text NOT NULL CHECK(length(content) BETWEEN 1 AND 200000), content_hash text NOT NULL,
 source_reference text, author_id uuid NOT NULL, reviewer_id uuid,
 created_at timestamptz NOT NULL DEFAULT now(), approved_at timestamptz,
 PRIMARY KEY(organization_id,project_id,application_id,document_id,version), UNIQUE(id),
 FOREIGN KEY(organization_id,project_id,application_id,document_id) REFERENCES knowledge_documents(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,author_id) REFERENCES organization_memberships(organization_id,user_id),
 FOREIGN KEY(organization_id,reviewer_id) REFERENCES organization_memberships(organization_id,user_id)
);
ALTER TABLE knowledge_documents ENABLE ROW LEVEL SECURITY; ALTER TABLE knowledge_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE knowledge_versions ENABLE ROW LEVEL SECURITY; ALTER TABLE knowledge_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY knowledge_document_read ON knowledge_documents FOR SELECT USING(aegis_project_access(organization_id,project_id));
CREATE POLICY knowledge_document_create ON knowledge_documents FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER']) AND owner_id=aegis_user_id());
CREATE POLICY knowledge_document_edit ON knowledge_documents FOR UPDATE USING(aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER'])) WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER']));
CREATE POLICY knowledge_version_read ON knowledge_versions FOR SELECT USING(aegis_project_access(organization_id,project_id));
CREATE POLICY knowledge_version_create ON knowledge_versions FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER']) AND author_id=aegis_user_id());
CREATE POLICY knowledge_version_approve ON knowledge_versions FOR UPDATE USING(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER'])) WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']));
GRANT SELECT,INSERT,UPDATE ON knowledge_documents TO aegis_runtime;
GRANT SELECT,INSERT,UPDATE ON knowledge_versions TO aegis_runtime;
CREATE INDEX knowledge_documents_scope_state ON knowledge_documents(organization_id,project_id,application_id,state,updated_at DESC);
CREATE INDEX knowledge_versions_scope_document ON knowledge_versions(organization_id,project_id,application_id,document_id,version DESC);
