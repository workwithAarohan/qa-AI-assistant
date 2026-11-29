package com.aegis.administration;

import com.aegis.identity.AuthenticatedIdentity;
import com.aegis.tenancy.*;
import com.aegis.authorization.*;
import java.util.*;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.http.HttpStatus;

@Service
public class AdministrationService {
    public record Resource(UUID id, String name, long revision) {}
    public record AuditEvent(UUID id, UUID actorId, String action, UUID subjectId, String beforeState, String afterState, String occurredAt) {}
    private final TenantTransactions tenants;
    private final JdbcClient jdbc;
    private final AuthorizationService authorization;
    public AdministrationService(TenantTransactions tenants, JdbcClient jdbc, AuthorizationService authorization) {
        this.tenants=tenants; this.jdbc=jdbc; this.authorization=authorization;
    }
    private void requireAdmin(UUID organization) {
        if (!jdbc.sql("SELECT aegis_org_admin(:org)").param("org",organization).query(Boolean.class).single())
            throw new AccessDeniedException("Organization administration permission required");
    }
    private String name(String name) {
        if (name==null || name.isBlank() || name.strip().length()>120)
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Name must contain 1 to 120 characters");
        return name.strip();
    }
    public boolean canAdmin(AuthenticatedIdentity identity, UUID org) {
        return tenants.organization(identity,org,scope -> jdbc.sql("SELECT aegis_org_admin(:org)").param("org",org).query(Boolean.class).single());
    }
    public boolean canAdminProject(AuthenticatedIdentity identity, UUID org, UUID project) {
        return tenants.organization(identity,org,scope -> {
            authorization.require(scope,project,Permission.PROJECT_READ);
            try { authorization.require(scope,project,Permission.PROJECT_ADMINISTER); return true; }
            catch (AccessDeniedException denied) { return false; }
        });
    }
    public Resource createProject(AuthenticatedIdentity identity, UUID org, String input) {
        String name=name(input);
        return tenants.organization(identity,org,scope -> {
            requireAdmin(org); UUID id=UUID.randomUUID();
            var result=jdbc.sql("INSERT INTO projects(organization_id,id,name,created_by) VALUES (:org,:id,:name,:actor) RETURNING id,name,revision")
                .param("org",org).param("id",id).param("name",name).param("actor",scope.userId()).query(Resource.class).single();
            jdbc.sql("INSERT INTO project_role_bindings(organization_id,project_id,id,user_id,role) VALUES (:org,:project,:id,:actor,'ADMINISTRATOR')")
                .param("org",org).param("project",id).param("id",UUID.randomUUID()).param("actor",scope.userId()).update();
            return result;
        });
    }
    public Resource rename(AuthenticatedIdentity identity, UUID org, UUID project, String input, long revision) {
        String name=name(input);
        return tenants.organization(identity,org,scope -> {
            if(project==null) requireAdmin(org); else authorization.require(scope,project,Permission.PROJECT_ADMINISTER);
            String table=project==null?"organizations":"projects";
            String filter=project==null?"":" AND organization_id=:org";
            var query=jdbc.sql("UPDATE "+table+" SET name=:name,revision=revision+1 WHERE id=:id AND revision=:revision"+filter+" RETURNING id,name,revision")
                .param("name",name).param("id",project==null?org:project).param("revision",revision);
            if(project!=null) query=query.param("org",org);
            return query.query(Resource.class).optional().orElseThrow(() -> new ResponseStatusException(HttpStatus.CONFLICT,"Resource changed; reload before saving"));
        });
    }
    public List<AuditEvent> audit(AuthenticatedIdentity identity, UUID org) {
        return tenants.organization(identity,org,scope -> {
            requireAdmin(org);
            return jdbc.sql("SELECT id,actor_id,action,subject_id,before_state::text,after_state::text,occurred_at::text FROM audit_events WHERE organization_id=:org ORDER BY occurred_at DESC,id LIMIT 100")
                .param("org",org).query(AuditEvent.class).list();
        });
    }
}
