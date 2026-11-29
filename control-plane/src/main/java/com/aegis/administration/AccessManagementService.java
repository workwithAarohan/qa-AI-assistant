package com.aegis.administration;

import com.aegis.identity.AuthenticatedIdentity;
import com.aegis.tenancy.*;
import com.aegis.authorization.ProjectRole;
import java.util.UUID;
import java.util.function.Function;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Service;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

@Service
public class AccessManagementService {
    private final TenantTransactions tenants;
    private final JdbcClient jdbc;
    public AccessManagementService(TenantTransactions tenants, JdbcClient jdbc) {this.tenants=tenants;this.jdbc=jdbc;}
    private <T> T administer(AuthenticatedIdentity identity, UUID org, Function<TenantScope,T> work) {
        return tenants.organization(identity,org,scope -> {
            if(!jdbc.sql("SELECT aegis_org_admin(:org)").param("org",org).query(Boolean.class).single())
                throw new AccessDeniedException("Organization administration permission required");
            return work.apply(scope);
        });
    }
    public String directory(AuthenticatedIdentity identity, UUID org) {
        return administer(identity,org,scope -> jdbc.sql("SELECT aegis_access_directory(:org)::text").param("org",org).query(String.class).single());
    }
    public AdministrationService.Resource createTeam(AuthenticatedIdentity identity, UUID org, String name) {
        if(name==null || name.isBlank() || name.strip().length()>120) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Name needs 1 to 120 characters");
        return administer(identity,org,scope -> jdbc.sql("INSERT INTO teams(organization_id,id,name) VALUES (:org,:id,:name) RETURNING id,name,1 AS revision")
            .param("org",org).param("id",UUID.randomUUID()).param("name",name.strip()).query(AdministrationService.Resource.class).single());
    }
    private void validate(UUID org, UUID project, UUID person, UUID team) {
        if(!jdbc.sql("SELECT aegis_access_subject_valid(:org,:project,:person,:team)")
            .param("org",org).param("project",project,java.sql.Types.OTHER).param("person",person,java.sql.Types.OTHER)
            .param("team",team,java.sql.Types.OTHER).query(Boolean.class).single()) throw new ResourceNotFoundException();
    }
    public boolean membership(AuthenticatedIdentity identity, UUID org, UUID team, UUID person, boolean add) {
        return administer(identity,org,scope -> {
            validate(org,null,null,team);
            if(add) validate(org,null,person,null);
            return jdbc.sql(add?"INSERT INTO team_memberships(organization_id,team_id,user_id) VALUES (:org,:team,:person) ON CONFLICT DO NOTHING"
                :"DELETE FROM team_memberships WHERE organization_id=:org AND team_id=:team AND user_id=:person")
                .param("org",org).param("team",team).param("person",person).update()>0;
        });
    }
    public boolean grant(AuthenticatedIdentity identity, UUID org, UUID project, UUID person, UUID team, String role) {
        try {ProjectRole.valueOf(role==null?"":role);} catch(IllegalArgumentException invalid) {throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Unknown project role");}
        return administer(identity,org,scope -> {
            validate(org,project,person,team);
            return jdbc.sql("INSERT INTO project_role_bindings(organization_id,project_id,id,user_id,team_id,role) VALUES (:org,:project,:id,:person,:team,:role) ON CONFLICT DO NOTHING")
                .param("org",org).param("project",project).param("id",UUID.randomUUID()).param("person",person,java.sql.Types.OTHER)
                .param("team",team,java.sql.Types.OTHER).param("role",role).update()>0;
        });
    }
    public boolean revoke(AuthenticatedIdentity identity, UUID org, UUID binding) {
        return administer(identity,org,scope -> jdbc.sql("SELECT aegis_revoke_project_role(:org,:binding)")
            .param("org",org).param("binding",binding).query(Boolean.class).single());
    }
}
