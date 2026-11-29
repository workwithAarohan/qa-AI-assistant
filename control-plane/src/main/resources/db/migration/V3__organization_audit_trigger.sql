-- Resolve record fields only in the branch for the corresponding table.
CREATE OR REPLACE FUNCTION aegis_record_administration() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE org uuid;
BEGIN
 -- Explicit provisioning sessions are outside the interactive audit boundary.
 IF (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='organizations' THEN
   org := NEW.id;
 ELSE
   org := NEW.organization_id;
 END IF;
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,before_state,after_state)
 VALUES (org,public.aegis_user_id(),TG_TABLE_NAME || '.' || lower(TG_OP),NEW.id,
 CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) ELSE NULL END,to_jsonb(NEW));
 RETURN NEW;
END
$$;
