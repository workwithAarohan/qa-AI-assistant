package com.aegis.authorization;

import com.aegis.tenancy.ResourceNotFoundException;
import com.aegis.tenancy.TenantScope;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;

@Service
public class AuthorizationService {
    private final JdbcClient jdbc;
    public AuthorizationService(JdbcClient jdbc) { this.jdbc = jdbc; }

    public void require(TenantScope scope, UUID project, Permission permission) {
        if (!jdbc.sql("SELECT EXISTS(SELECT 1 FROM projects WHERE organization_id = :org AND id = :project)")
                .param("org", scope.organizationId()).param("project", project).query(Boolean.class).single()) {
            throw new ResourceNotFoundException();
        }
        boolean allowed = jdbc.sql("""
                SELECT role FROM project_role_bindings b WHERE organization_id = :org AND project_id = :project
                AND (user_id = :user OR team_id IN (SELECT team_id FROM team_memberships WHERE user_id = :user))
                """).param("org", scope.organizationId()).param("project", project).param("user", scope.userId())
                .query(String.class).list().stream().map(ProjectRole::valueOf).anyMatch(role -> role.permits(permission));
        if (!allowed) throw new AccessDeniedException("Permission denied");
    }

    public void requireEnvironmentExecution(TenantScope scope, UUID project, UUID application, UUID environment) {
        require(scope, project, Permission.RUN_REQUEST);
        boolean allowed = jdbc.sql("""
                SELECT EXISTS(SELECT 1 FROM environment_grants WHERE organization_id = :org
                AND project_id = :project AND application_id = :app AND environment_id = :environment
                AND permission = 'RUN_REQUEST' AND (user_id = :user OR team_id IN (
                    SELECT team_id FROM team_memberships WHERE organization_id = :org AND user_id = :user)))
                """).param("org", scope.organizationId()).param("project", project).param("app", application)
                .param("environment", environment).param("user", scope.userId()).query(Boolean.class).single();
        if (!allowed) throw new AccessDeniedException("Environment execution grant required");
        // Callers must additionally validate the exact plan approval and environment policy before dispatch.
    }
}
