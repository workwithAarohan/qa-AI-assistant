CREATE TABLE organization_invitations (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES organizations(id), email text NOT NULL,
 token_hash text NOT NULL UNIQUE, invited_by uuid NOT NULL REFERENCES app_users(id),
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 accepted_at timestamptz, accepted_by uuid REFERENCES app_users(id), revoked_at timestamptz,
 CHECK (email=lower(trim(email)))
);
ALTER TABLE organization_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_invitations FORCE ROW LEVEL SECURITY;
-- These policies are limited to the trusted function owner, never the runtime role.
CREATE POLICY invitation_owner ON organization_invitations TO aegis_migrator USING(true) WITH CHECK(true);
CREATE POLICY user_provisioning ON app_users FOR INSERT TO aegis_migrator WITH CHECK(true);
CREATE POLICY membership_provisioning ON organization_memberships FOR INSERT TO aegis_migrator WITH CHECK(true);
CREATE POLICY membership_role_change ON organization_memberships FOR UPDATE TO aegis_migrator USING(true) WITH CHECK(true);
CREATE POLICY organization_lock ON organizations TO aegis_migrator USING(true) WITH CHECK(true);

CREATE FUNCTION aegis_membership_directory(org uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 IF NOT public.aegis_org_admin(org) THEN RAISE EXCEPTION 'Access denied' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object(
 'canManageRoles',EXISTS(SELECT 1 FROM public.organization_memberships WHERE organization_id=org AND user_id=public.aegis_user_id() AND active AND role='OWNER'),
 'members',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',m.user_id,'name',u.display_name,'role',m.role,'active',m.active AND u.active) ORDER BY u.display_name,m.user_id),'[]') FROM public.organization_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.organization_id=org),
 'invitations',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',i.id,'email',i.email,'expiresAt',i.expires_at,'status',CASE WHEN i.accepted_at IS NOT NULL THEN 'ACCEPTED' WHEN i.revoked_at IS NOT NULL THEN 'REVOKED' WHEN i.expires_at<=clock_timestamp() THEN 'EXPIRED' ELSE 'PENDING' END) ORDER BY i.created_at DESC,i.id),'[]') FROM public.organization_invitations i WHERE i.organization_id=org));
END $$;

CREATE FUNCTION aegis_create_invitation(org uuid, invitation uuid, address text, hash text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
BEGIN
 PERFORM 1 FROM public.organizations WHERE id=org FOR UPDATE;
 IF NOT public.aegis_org_admin(org) THEN RAISE EXCEPTION 'Access denied' USING ERRCODE='42501'; END IF;
 INSERT INTO public.organization_invitations(id,organization_id,email,token_hash,invited_by,expires_at)
 VALUES(invitation,org,address,hash,public.aegis_user_id(),clock_timestamp()+interval '7 days');
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,after_state)
 VALUES(org,public.aegis_user_id(),'invitation.created',invitation,jsonb_build_object('email',address));
END $$;

CREATE FUNCTION aegis_revoke_invitation(org uuid, invitation uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE changed integer;
BEGIN
 PERFORM 1 FROM public.organizations WHERE id=org FOR UPDATE;
 IF NOT public.aegis_org_admin(org) THEN RAISE EXCEPTION 'Access denied' USING ERRCODE='42501'; END IF;
 UPDATE public.organization_invitations SET revoked_at=clock_timestamp() WHERE id=invitation AND organization_id=org AND accepted_at IS NULL AND revoked_at IS NULL;
 GET DIAGNOSTICS changed=ROW_COUNT;
 IF changed>0 THEN
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id) VALUES(org,public.aegis_user_id(),'invitation.revoked',invitation);
 END IF;
 RETURN changed>0;
END $$;

CREATE FUNCTION aegis_change_organization_role(org uuid, person uuid, expected text, desired text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE previous text;
BEGIN
 PERFORM 1 FROM public.organizations WHERE id=org FOR UPDATE;
 IF NOT public.aegis_org_admin(org) OR NOT EXISTS(SELECT 1 FROM public.organization_memberships WHERE organization_id=org AND user_id=public.aegis_user_id() AND active AND role='OWNER') THEN
 RAISE EXCEPTION 'Owner required' USING ERRCODE='42501'; END IF;
 IF desired NOT IN ('OWNER','ADMINISTRATOR','MEMBER','BILLING_ADMINISTRATOR') THEN RAISE EXCEPTION 'Invalid role' USING ERRCODE='22023'; END IF;
 SELECT m.role INTO previous FROM public.organization_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.organization_id=org AND m.user_id=person AND m.active AND u.active;
 IF previous IS NULL OR previous<>expected THEN RAISE EXCEPTION 'Membership changed' USING ERRCODE='40001'; END IF;
 IF previous='OWNER' AND desired<>'OWNER' AND (SELECT count(*) FROM public.organization_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.organization_id=org AND m.active AND m.role='OWNER' AND u.active)<=1 THEN
 RAISE EXCEPTION 'Cannot remove the last active owner' USING ERRCODE='40001'; END IF;
 IF previous=desired THEN RETURN; END IF;
 UPDATE public.organization_memberships SET role=desired WHERE organization_id=org AND user_id=person;
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,before_state,after_state)
 VALUES(org,public.aegis_user_id(),'organization.role_changed',person,jsonb_build_object('role',previous),jsonb_build_object('role',desired));
END $$;

CREATE FUNCTION aegis_accept_invitation(hash text, issuer_value text, subject_value text, verified_email text, display_name_value text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE invitation public.organization_invitations%ROWTYPE; org uuid; person uuid;
BEGIN
 IF issuer_value IS DISTINCT FROM current_setting('aegis.issuer',true) OR subject_value IS DISTINCT FROM current_setting('aegis.subject',true)
 OR verified_email IS DISTINCT FROM current_setting('aegis.verified_email',true) OR nullif(verified_email,'') IS NULL THEN
 RAISE EXCEPTION 'Verified identity required' USING ERRCODE='42501'; END IF;
 SELECT organization_id INTO org FROM public.organization_invitations WHERE token_hash=hash;
 IF org IS NULL THEN RAISE EXCEPTION 'Invitation unavailable' USING ERRCODE='22023'; END IF;
 PERFORM 1 FROM public.organizations WHERE id=org AND active FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Invitation unavailable' USING ERRCODE='22023'; END IF;
 SELECT * INTO invitation FROM public.organization_invitations WHERE token_hash=hash FOR UPDATE;
 IF invitation.revoked_at IS NOT NULL OR invitation.accepted_at IS NOT NULL OR invitation.expires_at<=clock_timestamp() OR invitation.email<>verified_email THEN
 RAISE EXCEPTION 'Invitation unavailable' USING ERRCODE='22023'; END IF;
 -- Authority is checked again at acceptance, not just when the link was created.
 IF NOT EXISTS(SELECT 1 FROM public.organization_memberships m JOIN public.app_users u ON u.id=m.user_id WHERE m.organization_id=org AND m.user_id=invitation.invited_by AND m.active AND u.active AND m.role IN ('OWNER','ADMINISTRATOR')) THEN
 RAISE EXCEPTION 'Invitation unavailable' USING ERRCODE='22023'; END IF;
 SELECT id INTO person FROM public.app_users WHERE issuer=issuer_value AND subject=subject_value;
 IF person IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.app_users WHERE id=person AND active) THEN
 RAISE EXCEPTION 'Account unavailable' USING ERRCODE='42501'; END IF;
 IF person IS NULL THEN
 person:=gen_random_uuid();
 INSERT INTO public.app_users(id,issuer,subject,display_name) VALUES(person,issuer_value,subject_value,display_name_value);
 END IF;
 IF EXISTS(SELECT 1 FROM public.organization_memberships WHERE organization_id=org AND user_id=person AND NOT active) THEN
 RAISE EXCEPTION 'Membership unavailable' USING ERRCODE='42501'; END IF;
 INSERT INTO public.organization_memberships(organization_id,user_id,role) VALUES(org,person,'MEMBER') ON CONFLICT DO NOTHING;
 PERFORM set_config('aegis.user_id',person::text,true);
 PERFORM set_config('aegis.organization_id',org::text,true);
 UPDATE public.organization_invitations SET accepted_at=clock_timestamp(),accepted_by=person WHERE id=invitation.id;
 INSERT INTO public.audit_events(organization_id,actor_id,action,subject_id,after_state)
 VALUES(org,person,'invitation.accepted',invitation.id,jsonb_build_object('invitedBy',invitation.invited_by));
 RETURN org;
END $$;

REVOKE ALL ON FUNCTION aegis_membership_directory(uuid),aegis_create_invitation(uuid,uuid,text,text),aegis_revoke_invitation(uuid,uuid),aegis_change_organization_role(uuid,uuid,text,text),aegis_accept_invitation(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION aegis_membership_directory(uuid),aegis_create_invitation(uuid,uuid,text,text),aegis_revoke_invitation(uuid,uuid),aegis_change_organization_role(uuid,uuid,text,text),aegis_accept_invitation(text,text,text,text,text) TO aegis_runtime;
