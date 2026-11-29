package com.aegis.catalog;

import com.aegis.authorization.AuthorizationService;
import com.aegis.authorization.Permission;
import com.aegis.identity.AuthenticatedIdentity;
import com.aegis.tenancy.ResourceNotFoundException;
import com.aegis.tenancy.TenantTransactions;
import java.util.List;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;

@Service
public class CatalogService {
    public record NamedResource(UUID id, String name, long revision) {}
    public record EnvironmentResource(UUID id, String name, String classification) {}
    private final TenantTransactions tenants;
    private final AuthorizationService authorization;
    private final JdbcClient jdbc;

    public CatalogService(TenantTransactions tenants, AuthorizationService authorization, JdbcClient jdbc) {
        this.tenants = tenants; this.authorization = authorization; this.jdbc = jdbc;
    }

    public List<NamedResource> organizations(AuthenticatedIdentity identity) {
        return tenants.identity(identity, user -> jdbc.sql("SELECT id, name, revision FROM organizations ORDER BY name, id")
                .query(NamedResource.class).list());
    }

    public List<NamedResource> projects(AuthenticatedIdentity identity, UUID organization) {
        return tenants.organization(identity, organization, scope ->
                jdbc.sql("SELECT id, name, revision FROM projects WHERE organization_id = :org ORDER BY name, id")
                    .param("org", organization).query(NamedResource.class).list());
    }

    public List<NamedResource> applications(AuthenticatedIdentity identity, UUID organization, UUID project) {
        return tenants.organization(identity, organization, scope -> {
            authorization.require(scope, project, Permission.PROJECT_READ);
            return jdbc.sql("SELECT id, name, revision FROM applications WHERE organization_id = :org AND project_id = :project ORDER BY name, id")
                .param("org", organization).param("project", project).query(NamedResource.class).list();
        });
    }

    public List<EnvironmentResource> environments(AuthenticatedIdentity identity, UUID organization, UUID project, UUID application) {
        return tenants.organization(identity, organization, scope -> {
            authorization.require(scope, project, Permission.PROJECT_READ);
            boolean exists = jdbc.sql("SELECT EXISTS(SELECT 1 FROM applications WHERE organization_id = :org AND project_id = :project AND id = :app)")
                .param("org", organization).param("project", project).param("app", application).query(Boolean.class).single();
            if (!exists) throw new ResourceNotFoundException();
            return jdbc.sql("""
                SELECT id, name, classification FROM environments WHERE organization_id = :org
                AND project_id = :project AND application_id = :app ORDER BY name, id
                """).param("org", organization).param("project", project).param("app", application)
                .query(EnvironmentResource.class).list();
        });
    }
}
