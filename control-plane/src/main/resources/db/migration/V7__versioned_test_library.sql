CREATE FUNCTION aegis_library_permission(org uuid,project uuid,roles text[]) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT aegis_project_access(org,project) AND EXISTS(SELECT 1 FROM project_role_bindings b WHERE b.organization_id=org AND b.project_id=project AND b.role=ANY(roles)
 AND(b.user_id=aegis_user_id() OR b.team_id IN(SELECT team_id FROM team_memberships WHERE organization_id=org AND user_id=aegis_user_id())))
$$;
CREATE TABLE library_features(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,application_id uuid NOT NULL,id uuid NOT NULL,name text NOT NULL,
 PRIMARY KEY(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,project_id,application_id) REFERENCES applications(organization_id,project_id,id)
);
CREATE UNIQUE INDEX library_feature_name ON library_features(organization_id,project_id,application_id,lower(name));
CREATE TABLE library_cases(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,application_id uuid NOT NULL,id uuid NOT NULL,
 current_version bigint NOT NULL DEFAULT 0,created_by uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,project_id,application_id) REFERENCES applications(organization_id,project_id,id),
 FOREIGN KEY(organization_id,created_by) REFERENCES organization_memberships(organization_id,user_id)
);
CREATE TABLE library_drafts(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,application_id uuid NOT NULL,id uuid NOT NULL,
 author_id uuid NOT NULL,revision bigint NOT NULL DEFAULT 1,submitted boolean NOT NULL DEFAULT false,
 target_case_id uuid,base_version bigint NOT NULL DEFAULT 0,published_case_id uuid,published_version bigint,
 feature_name text NOT NULL,title text NOT NULL,objective text NOT NULL,preconditions text[] NOT NULL,
 expected_results text[] NOT NULL,dependencies uuid[] NOT NULL,priority text NOT NULL CHECK(priority IN('low','medium','high','critical')),
 definition_hash text NOT NULL,source_reference text,unresolved_dependencies text[] NOT NULL DEFAULT '{}',
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,project_id,application_id) REFERENCES applications(organization_id,project_id,id),
 FOREIGN KEY(organization_id,author_id) REFERENCES organization_memberships(organization_id,user_id),
 FOREIGN KEY(organization_id,project_id,application_id,target_case_id) REFERENCES library_cases(organization_id,project_id,application_id,id)
);
CREATE UNIQUE INDEX library_source_draft ON library_drafts(organization_id,project_id,application_id,author_id,source_reference) WHERE source_reference IS NOT NULL AND target_case_id IS NULL;
ALTER TABLE library_drafts ADD CHECK(source_reference IS NULL OR octet_length(source_reference)<=2000);
CREATE TABLE library_versions(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,application_id uuid NOT NULL,case_id uuid NOT NULL,
 version bigint NOT NULL,id uuid NOT NULL UNIQUE,feature_id uuid NOT NULL,
 feature_name text NOT NULL,title text NOT NULL,objective text NOT NULL,preconditions text[] NOT NULL,
 expected_results text[] NOT NULL,dependencies uuid[] NOT NULL,priority text NOT NULL,
 definition_hash text NOT NULL,source_reference text,author_id uuid NOT NULL,reviewer_id uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,project_id,application_id,case_id,version),
 FOREIGN KEY(organization_id,project_id,application_id,case_id) REFERENCES library_cases(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,project_id,application_id,feature_id) REFERENCES library_features(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,author_id) REFERENCES organization_memberships(organization_id,user_id),
 FOREIGN KEY(organization_id,reviewer_id) REFERENCES organization_memberships(organization_id,user_id),
 CHECK(author_id<>reviewer_id)
);
CREATE TABLE library_reviews(
 organization_id uuid NOT NULL,project_id uuid NOT NULL,application_id uuid NOT NULL,id uuid NOT NULL,
 draft_id uuid NOT NULL,revision bigint NOT NULL,author_id uuid NOT NULL,reviewer_id uuid NOT NULL,
 decision text NOT NULL CHECK(decision IN('PUBLISHED','CHANGES_REQUESTED')),definition_hash text NOT NULL,
 note text NOT NULL,case_id uuid,version bigint,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,project_id,application_id,draft_id,revision),
 FOREIGN KEY(organization_id,project_id,application_id,draft_id) REFERENCES library_drafts(organization_id,project_id,application_id,id),
 FOREIGN KEY(organization_id,author_id) REFERENCES organization_memberships(organization_id,user_id),
 FOREIGN KEY(organization_id,reviewer_id) REFERENCES organization_memberships(organization_id,user_id),
 CHECK(author_id<>reviewer_id)
);
ALTER TABLE library_cases ADD CONSTRAINT library_current_version FOREIGN KEY(organization_id,project_id,application_id,id,current_version) REFERENCES library_versions(organization_id,project_id,application_id,case_id,version) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE library_drafts ADD CONSTRAINT library_published_draft FOREIGN KEY(organization_id,project_id,application_id,published_case_id,published_version) REFERENCES library_versions(organization_id,project_id,application_id,case_id,version);
ALTER TABLE library_reviews ADD CONSTRAINT library_review_version FOREIGN KEY(organization_id,project_id,application_id,case_id,version) REFERENCES library_versions(organization_id,project_id,application_id,case_id,version);
ALTER TABLE library_features ENABLE ROW LEVEL SECURITY;ALTER TABLE library_features FORCE ROW LEVEL SECURITY;
ALTER TABLE library_cases ENABLE ROW LEVEL SECURITY;ALTER TABLE library_cases FORCE ROW LEVEL SECURITY;
ALTER TABLE library_drafts ENABLE ROW LEVEL SECURITY;ALTER TABLE library_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE library_versions ENABLE ROW LEVEL SECURITY;ALTER TABLE library_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE library_reviews ENABLE ROW LEVEL SECURITY;ALTER TABLE library_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY feature_read ON library_features FOR SELECT USING(aegis_project_access(organization_id,project_id));
CREATE POLICY feature_publish ON library_features FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']));
CREATE POLICY case_read ON library_cases FOR SELECT USING(aegis_project_access(organization_id,project_id));
CREATE POLICY case_create ON library_cases FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']) AND created_by=aegis_user_id());
CREATE POLICY case_publish ON library_cases FOR UPDATE USING(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER'])) WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']));
CREATE POLICY draft_read ON library_drafts FOR SELECT USING(aegis_project_access(organization_id,project_id) AND (author_id=aegis_user_id() OR (submitted AND aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']))));
CREATE POLICY draft_create ON library_drafts FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER']) AND author_id=aegis_user_id() AND revision=1 AND NOT submitted AND published_version IS NULL AND published_case_id IS NULL);
CREATE POLICY draft_edit ON library_drafts FOR UPDATE USING(published_version IS NULL AND ((author_id=aegis_user_id() AND aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER'])) OR (submitted AND author_id<>aegis_user_id() AND aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']))))
 WITH CHECK((author_id=aegis_user_id() AND aegis_library_permission(organization_id,project_id,ARRAY['AUTHOR','REVIEWER'])) OR (author_id<>aegis_user_id() AND aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER'])));
CREATE POLICY version_read ON library_versions FOR SELECT USING(aegis_project_access(organization_id,project_id));
CREATE POLICY version_publish ON library_versions FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']) AND reviewer_id=aegis_user_id() AND author_id<>aegis_user_id());
CREATE POLICY review_read ON library_reviews FOR SELECT USING(aegis_project_access(organization_id,project_id) AND (author_id=aegis_user_id() OR aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER'])));
CREATE POLICY review_append ON library_reviews FOR INSERT WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']) AND reviewer_id=aegis_user_id() AND author_id<>reviewer_id);
GRANT SELECT,INSERT ON library_features,library_versions,library_reviews TO aegis_runtime;
GRANT SELECT,INSERT ON library_cases,library_drafts TO aegis_runtime;
GRANT UPDATE(current_version) ON library_cases TO aegis_runtime;
GRANT UPDATE ON library_drafts TO aegis_runtime;
CREATE FUNCTION aegis_guard_draft_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.organization_id<>OLD.organization_id OR NEW.project_id<>OLD.project_id OR NEW.application_id<>OLD.application_id OR NEW.id<>OLD.id OR NEW.author_id<>OLD.author_id OR NEW.target_case_id IS DISTINCT FROM OLD.target_case_id OR NEW.base_version<>OLD.base_version OR NEW.created_at<>OLD.created_at OR NEW.source_reference IS DISTINCT FROM OLD.source_reference THEN
 RAISE EXCEPTION 'Draft identity cannot change' USING ERRCODE='42501'; END IF;
 IF aegis_user_id()=OLD.author_id THEN
  IF NEW.published_version IS DISTINCT FROM OLD.published_version OR NEW.published_case_id IS DISTINCT FROM OLD.published_case_id OR NEW.revision<>OLD.revision+1 THEN RAISE EXCEPTION 'Authors cannot publish' USING ERRCODE='42501';END IF;
 ELSE
  IF (to_jsonb(NEW)-ARRAY['submitted','published_case_id','published_version','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['submitted','published_case_id','published_version','updated_at']) THEN
  RAISE EXCEPTION 'Reviewers cannot change the reviewed definition' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER draft_guard BEFORE UPDATE ON library_drafts FOR EACH ROW EXECUTE FUNCTION aegis_guard_draft_change();
-- Organization administrators receive audit metadata, never private draft/review content.
CREATE FUNCTION aegis_library_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE row_data jsonb;
BEGIN
 IF (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) THEN RETURN NEW;END IF;
 row_data:=to_jsonb(NEW);
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,after_state)
 VALUES(NEW.organization_id,public.aegis_user_id(),TG_TABLE_NAME||'.'||lower(TG_OP),NEW.id,
 jsonb_strip_nulls(jsonb_build_object('revision',row_data->'revision','version',row_data->'version','definitionHash',row_data->'definition_hash','decision',row_data->'decision','submitted',row_data->'submitted','currentVersion',row_data->'current_version')));
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION aegis_library_audit() FROM PUBLIC;
CREATE TRIGGER library_feature_audit AFTER INSERT ON library_features FOR EACH ROW EXECUTE FUNCTION aegis_library_audit();
CREATE TRIGGER library_case_audit AFTER INSERT OR UPDATE ON library_cases FOR EACH ROW EXECUTE FUNCTION aegis_library_audit();
CREATE TRIGGER library_draft_audit AFTER INSERT OR UPDATE ON library_drafts FOR EACH ROW EXECUTE FUNCTION aegis_library_audit();
CREATE TRIGGER library_version_audit AFTER INSERT ON library_versions FOR EACH ROW EXECUTE FUNCTION aegis_library_audit();
CREATE TRIGGER library_review_audit AFTER INSERT ON library_reviews FOR EACH ROW EXECUTE FUNCTION aegis_library_audit();
-- A reviewed draft becomes private again after changes are requested. Close it through
-- a narrow owner command, rather than expanding runtime SELECT visibility after review.
CREATE POLICY draft_review_owner_read ON library_drafts FOR SELECT TO aegis_migrator USING(true);
CREATE POLICY draft_review_owner_close ON library_drafts FOR UPDATE TO aegis_migrator USING(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER'])) WITH CHECK(aegis_library_permission(organization_id,project_id,ARRAY['REVIEWER']));
CREATE FUNCTION aegis_close_library_review(org uuid,project uuid,app uuid,draft uuid,expected_revision bigint,published_case uuid,published_version_value bigint) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NOT public.aegis_library_permission(org,project,ARRAY['REVIEWER']) OR NOT EXISTS(
 SELECT 1 FROM public.library_drafts d JOIN public.library_reviews r ON r.organization_id=d.organization_id AND r.project_id=d.project_id AND r.application_id=d.application_id AND r.draft_id=d.id AND r.revision=d.revision
 WHERE d.organization_id=org AND d.project_id=project AND d.application_id=app AND d.id=draft AND d.revision=expected_revision AND d.submitted AND d.published_version IS NULL
 AND d.author_id<>public.aegis_user_id() AND r.reviewer_id=public.aegis_user_id() AND r.author_id=d.author_id AND r.definition_hash=d.definition_hash
 AND r.case_id IS NOT DISTINCT FROM published_case AND r.version IS NOT DISTINCT FROM published_version_value
 ) THEN RAISE EXCEPTION 'Exact independent review required' USING ERRCODE='42501';END IF;
 UPDATE public.library_drafts SET submitted=false,published_case_id=published_case,published_version=published_version_value,updated_at=now()
 WHERE organization_id=org AND project_id=project AND application_id=app AND id=draft;
END $$;
REVOKE ALL ON FUNCTION aegis_close_library_review(uuid,uuid,uuid,uuid,bigint,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_close_library_review(uuid,uuid,uuid,uuid,bigint,uuid,bigint) TO aegis_runtime;
