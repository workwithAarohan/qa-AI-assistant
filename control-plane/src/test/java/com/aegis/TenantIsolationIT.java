package com.aegis;

import com.aegis.catalog.CatalogService;
import com.aegis.identity.AuthenticatedIdentity;
import com.aegis.tenancy.TenantTransactions;
import com.aegis.authorization.*;
import java.sql.DriverManager;
import java.util.UUID;
import javax.sql.DataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.init.ScriptUtils;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.support.TransactionTemplate;
import static org.assertj.core.api.Assertions.*;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest(properties = {"spring.datasource.hikari.maximum-pool-size=1", "AEGIS_LOCAL_PASSWORD=integration-test-password"})
@ActiveProfiles("local")
@AutoConfigureMockMvc
class TenantIsolationIT {
    static UUID id(int value) { return UUID.fromString("00000000-0000-0000-0000-" + String.format("%012d", value)); }
    static final AuthenticatedIdentity ALICE = new AuthenticatedIdentity("local", "alice");
    static final AuthenticatedIdentity BOB = new AuthenticatedIdentity("local", "bob");
    @Autowired MockMvc mvc;
    @Autowired CatalogService catalog;
    @Autowired TenantTransactions tenants;
    @Autowired JdbcClient jdbc;
    @Autowired DataSource dataSource;
    @Autowired TransactionTemplate transaction;
    @Autowired AuthorizationService authorization;
    @Autowired com.aegis.configuration.DatabaseRoleGuard roleGuard;

    @BeforeEach void seed() throws Exception {
        try (var connection = DriverManager.getConnection(System.getenv("AEGIS_DATABASE_URL"),
                System.getenv("AEGIS_TEST_ADMIN_USER"), System.getenv("AEGIS_TEST_ADMIN_PASSWORD"))) {
            ScriptUtils.executeSqlScript(connection, new ClassPathResource("catalog-fixture.sql"));
        }
    }

    @Test void anonymousApiIsUnauthorizedRatherThanRedirectedToHtml() throws Exception {
        mvc.perform(get("/api/organizations")).andExpect(status().isUnauthorized());
    }
    @Test void localFormLoginAuthenticatesAndSessionRequiresCsrfForLogout() throws Exception {
        mvc.perform(post("/login").with(csrf()).param("username", "alice").param("password", "integration-test-password"))
            .andExpect(status().is3xxRedirection()).andExpect(redirectedUrl("/"));
        mvc.perform(post("/login").with(csrf()).param("username", "alice").param("password", "wrong"))
            .andExpect(redirectedUrl("/login?error"));
        mvc.perform(post("/logout").with(user("alice"))).andExpect(status().isForbidden());
        mvc.perform(get("/api/session").with(user("alice"))).andExpect(status().isOk())
            .andExpect(jsonPath("$.csrfToken").isNotEmpty());
    }
    @SuppressWarnings("null")
    @Test void teamGrantListsOnlyAccessibleProjects() throws Exception {
        mvc.perform(get("/api/organizations/" + id(11) + "/projects").with(user("alice")))
            .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(1))
            .andExpect(jsonPath("$[0].name").value("Payments"));
        assertThat(catalog.applications(ALICE, id(11), id(21))).extracting(CatalogService.NamedResource::name).containsExactly("Checkout");
    }
    @Test void foreignOrganizationAndUnassignedProjectAreNotDiscoverable() throws Exception {
        mvc.perform(get("/api/organizations/" + id(11) + "/projects").with(user("bob"))).andExpect(status().isNotFound());
        mvc.perform(get("/api/organizations/" + id(11) + "/projects/" + id(23) + "/applications").with(user("alice")))
            .andExpect(status().isNotFound());
        mvc.perform(get("/api/organizations/" + id(11) + "/projects/" + id(21) + "/applications/" + id(42) + "/environments")
            .with(user("alice"))).andExpect(status().isNotFound());
    }
    @Test void organizationAdministratorHasNoImplicitProjectAccess() {
        assertThat(catalog.projects(new AuthenticatedIdentity("local", "charlie"), id(11))).isEmpty();
    }
    @Test void unknownIdentityCannotUseAuthenticatedSession() throws Exception {
        mvc.perform(get("/api/organizations").with(user("unprovisioned"))).andExpect(status().isForbidden());
    }
    @Test void membershipAndTeamRevocationTakeEffectWithoutNewLogin() throws Exception {
        try (var connection = admin(); var statement = connection.createStatement()) {
            statement.executeUpdate("DELETE FROM team_memberships WHERE user_id = '" + id(1) + "'");
        }
        assertThat(catalog.projects(ALICE, id(11))).isEmpty();
        try (var connection = admin(); var statement = connection.createStatement()) {
            statement.executeUpdate("UPDATE organization_memberships SET active=false WHERE user_id = '" + id(2) + "'");
        }
        mvc.perform(get("/api/organizations/" + id(12) + "/projects").with(user("bob"))).andExpect(status().isNotFound());
    }
    @Test void directDatabaseQueriesCannotReadOutsideOrganizationOrProject() {
        tenants.organization(ALICE, id(11), scope -> {
            assertThat(jdbc.sql("SELECT name FROM applications").query(String.class).list()).containsExactly("Checkout");
            assertThat(jdbc.sql("SELECT name FROM environments ORDER BY name").query(String.class).list()).containsExactly("Production", "Staging");
            return null;
        });
    }
    @SuppressWarnings("null")
    @Test void pooledConnectionResetsTenantAndActorEvenAfterRollback() {
        assertThatThrownBy(() -> tenants.organization(ALICE, id(11), scope -> { throw new IllegalStateException("rollback"); }))
            .isInstanceOf(IllegalStateException.class);
        assertThat(jdbc.sql("SELECT name FROM applications").query(String.class).list()).isEmpty();
        assertThat(jdbc.sql("SELECT name FROM organizations").query(String.class).list()).isEmpty();
        assertThat(catalog.projects(BOB, id(12))).extracting(CatalogService.NamedResource::name).containsExactly("Customer Portal");
        assertThat(catalog.projects(ALICE, id(12))).isEmpty();
        assertThat(catalog.projects(ALICE, id(11))).hasSize(1);
        assertThat(jdbc.sql("SELECT name FROM applications").query(String.class).list()).isEmpty();
    }
    @Test void viewerCannotAuthorizeMutationAndRuntimeCannotWriteOrBypassRls() {
        assertThatThrownBy(() -> tenants.organization(ALICE, id(11), scope -> {
            authorization.require(scope, id(21), Permission.REPAIR_APPROVE); return null;
        })).isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
        assertThat(jdbc.sql("UPDATE projects SET name='changed'").update()).isZero();
        assertThat(jdbc.sql("SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user").query(Boolean.class).single()).isFalse();
    }
    @Test void compositeForeignKeysRejectCrossTenantReferences() throws Exception {
        try (var connection = admin(); var statement = connection.createStatement()) {
            assertThatThrownBy(() -> statement.executeUpdate("INSERT INTO applications(organization_id,project_id,id,name) VALUES ('"
                + id(11) + "','" + id(22) + "','" + id(99) + "','Invalid')"))
                .isInstanceOf(java.sql.SQLException.class);
        }
    }
    @Test void executionNeedsBothProjectRoleAndExactEnvironmentGrant() {
        tenants.organization(BOB, id(12), scope -> {
            authorization.requireEnvironmentExecution(scope, id(22), id(42), id(53));
            assertThatThrownBy(() -> authorization.requireEnvironmentExecution(scope, id(22), id(42), id(52)))
                .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
            return null;
        });
        assertThatThrownBy(() -> tenants.organization(ALICE, id(11), scope -> {
            authorization.requireEnvironmentExecution(scope, id(21), id(41), id(52)); return null;
        })).isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
    }
    @Test void oidcIdentityUsesIssuerAndSubjectRatherThanDisplayName() throws Exception {
        try (var connection = admin(); var statement = connection.createStatement()) {
            statement.executeUpdate("UPDATE app_users SET issuer='https://identity.example.test', subject='external-alice' WHERE id='" + id(1) + "'");
        }
        mvc.perform(get("/api/organizations").with(oidcLogin().idToken(token -> token
            .issuer("https://identity.example.test").subject("external-alice"))))
            .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(2));
        mvc.perform(get("/api/organizations").with(oidcLogin().idToken(token -> token
            .issuer("https://different-issuer.example.test").subject("external-alice"))))
            .andExpect(status().isForbidden());
    }
    @Test void runtimeGuardRejectsTablesWithoutForcedRowSecurity() throws Exception {
        try (var connection = admin(); var statement = connection.createStatement()) {
            statement.executeUpdate("ALTER TABLE projects NO FORCE ROW LEVEL SECURITY");
            try {
                assertThatThrownBy(() -> roleGuard.run(null)).isInstanceOf(IllegalStateException.class);
            } finally {
                statement.executeUpdate("ALTER TABLE projects FORCE ROW LEVEL SECURITY");
            }
        }
        assertThatCode(() -> roleGuard.run(null)).doesNotThrowAnyException();
    }
    @Test void nestedScopeChangesCannotOverwriteAnActiveTenantTransaction() {
        tenants.organization(ALICE, id(11), scope -> {
            assertThatThrownBy(() -> tenants.organization(BOB, id(12), other -> null))
                .isInstanceOf(IllegalStateException.class);
            assertThat(jdbc.sql("SELECT name FROM applications").query(String.class).list()).containsExactly("Checkout");
            return null;
        });
    }
    @Autowired com.aegis.administration.AdministrationService administration;
    @Test void administrationCreatesProjectWithAtomicAuditAndRejectsStaleUpdates() throws Exception {
        var project=administration.createProject(BOB,id(12),"New Project");
        assertThat(administration.audit(BOB,id(12))).hasSize(2);
        administration.rename(BOB,id(12),project.id(),"Renamed",1);
        assertThat(administration.audit(BOB,id(12))).hasSize(3);
        assertThatThrownBy(() -> administration.rename(BOB,id(12),project.id(),"Stale",1))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThat(administration.audit(BOB,id(12))).hasSize(3);
        assertThatThrownBy(() -> administration.createProject(ALICE,id(11),"Denied"))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
        mvc.perform(post("/api/organizations/"+id(12)+"/projects").with(user("bob"))
            .contentType("application/json").content("{\"name\":\"Missing csrf\"}"))
            .andExpect(status().isForbidden());
    }
    @Test void auditFailureRollsBackProjectCreationAndHistoryCannotBeEdited() throws Exception {
        try(var c=admin();var st=c.createStatement()) { st.execute("ALTER TABLE audit_events ADD CONSTRAINT reject_test_audit CHECK (action <> 'projects.insert')"); }
        try {
            assertThatThrownBy(() -> administration.createProject(BOB,id(12),"Must roll back"))
                .isInstanceOf(org.springframework.dao.DataAccessException.class);
        } finally {
            try(var c=admin();var st=c.createStatement()) { st.execute("ALTER TABLE audit_events DROP CONSTRAINT reject_test_audit"); }
        }
        assertThat(catalog.projects(BOB,id(12))).hasSize(1);
        assertThat(administration.audit(BOB,id(12))).isEmpty();
        assertThatThrownBy(() -> jdbc.sql("DELETE FROM audit_events").update())
            .isInstanceOf(org.springframework.dao.DataAccessException.class);
    }
    @Test void administrationHttpRequiresCsrfAndRoleAndKeepsTenantBoundary() throws Exception {
        String body="{\"name\":\"Project\"}";
        mvc.perform(post("/api/organizations/"+id(12)+"/projects").with(user("bob"))
            .contentType("application/json").content(body)).andExpect(status().isForbidden());
        mvc.perform(post("/api/organizations/"+id(11)+"/projects").with(user("alice")).with(csrf())
            .contentType("application/json").content(body)).andExpect(status().isForbidden());
        mvc.perform(post("/api/organizations/"+id(11)+"/projects").with(user("bob")).with(csrf())
            .contentType("application/json").content(body)).andExpect(status().isNotFound());
        mvc.perform(post("/api/organizations/"+id(12)+"/projects").with(user("bob")).with(csrf())
            .contentType("application/json").content(body)).andExpect(status().isCreated());
        mvc.perform(get("/api/organizations/"+id(12)+"/audit-events").with(user("alice")))
            .andExpect(status().isForbidden());
    }
    @Test void renameCapabilitiesAreProjectScopedAndOrganizationRenameChecksRevision() throws Exception {
        assertThat(administration.canAdminProject(BOB,id(12),id(22))).isFalse();
        var project=administration.createProject(BOB,id(12),"Admin project");
        assertThat(administration.canAdminProject(BOB,id(12),project.id())).isTrue();
        mvc.perform(get("/api/organizations/"+id(11)+"/projects/"+id(21)+"/administration").with(user("alice")))
            .andExpect(status().isOk()).andExpect(jsonPath("$.canAdminister").value(false));
        var renamed=administration.rename(BOB,id(12),null,"Northwind updated",1);
        assertThat(renamed.revision()).isEqualTo(2);
        assertThatThrownBy(() -> administration.rename(BOB,id(12),null,"Stale",1))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
    }
    @Autowired com.aegis.administration.AccessManagementService access;
    @Test void teamAccessIsScopedRevocableAndAuditedWithoutImplicitAdminContentAccess() {
        var charlie=new AuthenticatedIdentity("local","charlie");
        var team=access.createTeam(charlie,id(11),"Release QA");
        assertThat(access.grant(charlie,id(11),id(23),null,team.id(),"VIEWER")).isTrue();
        assertThat(access.grant(charlie,id(11),id(23),null,team.id(),"VIEWER")).isFalse();
        assertThat(catalog.projects(charlie,id(11))).isEmpty();
        assertThat(access.membership(charlie,id(11),team.id(),id(1),true)).isTrue();
        assertThat(catalog.projects(ALICE,id(11))).hasSize(2);
        assertThat(access.membership(charlie,id(11),team.id(),id(1),false)).isTrue();
        assertThat(catalog.projects(ALICE,id(11))).hasSize(1);
        assertThat(administration.audit(charlie,id(11))).hasSize(4);
        assertThatThrownBy(() -> access.grant(charlie,id(11),id(22),id(1),null,"VIEWER"))
            .isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
        assertThatThrownBy(() -> access.membership(charlie,id(11),team.id(),id(2),true))
            .isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
        assertThatThrownBy(() -> access.grant(charlie,id(11),id(21),id(1),null,"OWNER"))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThatThrownBy(() -> access.directory(ALICE,id(11)))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
    }
    @Test void directRoleRevocationAndDirectoryCannotCrossOrganizations() throws Exception {
        var charlie=new AuthenticatedIdentity("local","charlie");
        access.grant(charlie,id(11),id(23),id(1),null,"AUTHOR");
        UUID binding=tenants.organization(ALICE,id(11),scope -> jdbc.sql("SELECT id FROM project_role_bindings WHERE project_id=:id")
            .param("id",id(23)).query(UUID.class).single());
        assertThat(access.revoke(BOB,id(12),binding)).isFalse();
        assertThat(access.revoke(charlie,id(11),binding)).isTrue();
        assertThat(catalog.projects(ALICE,id(11))).hasSize(1);
        assertThat(administration.audit(charlie,id(11))).hasSize(2);
        mvc.perform(get("/api/organizations/"+id(12)+"/access").with(user("bob")))
            .andExpect(status().isOk()).andExpect(jsonPath("$.teams").isArray());
        mvc.perform(post("/api/organizations/"+id(12)+"/access/teams").with(user("bob"))
            .contentType("application/json").content("{\"name\":\"Denied\"}"))
            .andExpect(status().isForbidden());
    }
    @Test void failedAccessAuditRollsBackRevocation() throws Exception {
        var charlie=new AuthenticatedIdentity("local","charlie");
        var team=access.createTeam(charlie,id(11),"Audit rollback");
        access.membership(charlie,id(11),team.id(),id(1),true);
        access.grant(charlie,id(11),id(23),null,team.id(),"VIEWER");
        try(var connection=admin();var statement=connection.createStatement()) {
            statement.execute("ALTER TABLE audit_events ADD CONSTRAINT reject_roster_removal CHECK(action <> 'team_memberships.delete')");
        }
        try {
            assertThatThrownBy(() -> access.membership(charlie,id(11),team.id(),id(1),false))
                .isInstanceOf(org.springframework.dao.DataAccessException.class);
        } finally {
            try(var connection=admin();var statement=connection.createStatement()) {
                statement.execute("ALTER TABLE audit_events DROP CONSTRAINT reject_roster_removal");
            }
        }
        assertThat(catalog.projects(ALICE,id(11))).hasSize(2);
        assertThat(administration.audit(charlie,id(11))).hasSize(3);
    }
    @Autowired com.aegis.administration.MembershipService memberships;
    @Test void invitationRequiresVerifiedEmailAndIsSingleUse() throws Exception {
        var invitation=memberships.invite(BOB,id(12),"new@example.test");
        mvc.perform(post("/api/invitations/accept").with(csrf()).with(oidcLogin().idToken(token -> token
            .issuer("https://identity.example.test").subject("new-user").claim("email","new@example.test").claim("email_verified",false)))
            .contentType("application/json").content("{\"token\":\""+invitation.token()+"\"}"))
            .andExpect(status().isForbidden());
        var identity=new AuthenticatedIdentity("https://identity.example.test","new-user");
        assertThatThrownBy(() -> memberships.accept(identity,"wrong@example.test","New User",invitation.token()))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        mvc.perform(post("/api/invitations/accept").with(csrf()).with(oidcLogin().idToken(token -> token
            .issuer(identity.issuer()).subject(identity.subject()).claim("email","new@example.test").claim("email_verified",true)))
            .contentType("application/json").content("{\"token\":\""+invitation.token()+"\"}"))
            .andExpect(status().isOk()).andExpect(jsonPath("$.organizationId").value(id(12).toString()));
        assertThat(catalog.organizations(identity)).hasSize(1);
        assertThat(catalog.projects(identity,id(12))).isEmpty();
        assertThatThrownBy(() -> memberships.accept(identity,"new@example.test","New User",invitation.token()))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThat(memberships.directory(BOB,id(12))).doesNotContain(invitation.token()).doesNotContain("token_hash");
        assertThat(administration.audit(BOB,id(12))).hasSize(2);
    }
    @Test void revokedExpiredAndDeauthorizedInvitationsCannotProvisionUsers() throws Exception {
        var identity=new AuthenticatedIdentity("https://identity.example.test","outsider");
        var revoked=memberships.invite(BOB,id(12),"outsider@example.test");
        assertThat(memberships.revoke(BOB,id(12),revoked.id())).isTrue();
        assertThatThrownBy(() -> memberships.accept(identity,"outsider@example.test","Outsider",revoked.token()))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        var expired=memberships.invite(BOB,id(12),"outsider@example.test");
        try(var connection=admin();var statement=connection.createStatement()) {
            statement.execute("UPDATE organization_invitations SET expires_at=now()-interval '1 second' WHERE id='"+expired.id()+"'");
        }
        assertThatThrownBy(() -> memberships.accept(identity,"outsider@example.test","Outsider",expired.token()))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        var stale=memberships.invite(BOB,id(12),"outsider@example.test");
        try(var connection=admin();var statement=connection.createStatement()) {
            statement.execute("UPDATE organization_memberships SET role='MEMBER' WHERE organization_id='"+id(12)+"' AND user_id='"+id(2)+"'");
        }
        assertThatThrownBy(() -> memberships.accept(identity,"outsider@example.test","Outsider",stale.token()))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
    }
    @Test void onlyOwnerCanChangeOrganizationRolesAndLastOwnerIsProtected() {
        var charlie=new AuthenticatedIdentity("local","charlie");
        assertThatThrownBy(() -> memberships.role(charlie,id(11),id(1),"MEMBER","OWNER"))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
        assertThatThrownBy(() -> memberships.role(BOB,id(12),id(2),"OWNER","MEMBER"))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        memberships.role(BOB,id(12),id(1),"MEMBER","OWNER");
        memberships.role(BOB,id(12),id(2),"OWNER","MEMBER");
        assertThatThrownBy(() -> memberships.role(ALICE,id(12),id(1),"OWNER","MEMBER"))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThat(administration.audit(ALICE,id(12))).hasSize(2);
        assertThatThrownBy(() -> memberships.invite(BOB,id(12),"denied@example.test"))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
    }
    @Test void invitationAuditFailureRollsBackProvisioningAndSuspensionCannotBeBypassed() throws Exception {
        var identity=new AuthenticatedIdentity("https://identity.example.test","audit-new-user");
        var invitation=memberships.invite(BOB,id(12),"audit@example.test");
        try(var connection=admin();var statement=connection.createStatement()) {
            statement.execute("ALTER TABLE audit_events ADD CONSTRAINT reject_acceptance CHECK(action <> 'invitation.accepted')");
        }
        try {
            assertThatThrownBy(() -> memberships.accept(identity,"audit@example.test","Audit",invitation.token()))
                .isInstanceOf(org.springframework.dao.DataAccessException.class);
        } finally {
            try(var connection=admin();var statement=connection.createStatement()) {statement.execute("ALTER TABLE audit_events DROP CONSTRAINT reject_acceptance");}
        }
        try(var connection=admin();var statement=connection.createStatement();var rows=statement.executeQuery("SELECT count(*) FROM app_users WHERE subject='audit-new-user'")) {
            rows.next();assertThat(rows.getInt(1)).isZero();
        }
        assertThat(memberships.accept(identity,"audit@example.test","Audit",invitation.token())).isEqualTo(id(12));
        var suspended=memberships.invite(BOB,id(12),"suspended@example.test");
        try(var connection=admin();var statement=connection.createStatement()) {
            statement.execute("UPDATE app_users SET issuer='https://identity.example.test',subject='suspended' WHERE id='"+id(1)+"'");
            statement.execute("UPDATE organization_memberships SET active=false WHERE organization_id='"+id(12)+"' AND user_id='"+id(1)+"'");
        }
        assertThatThrownBy(() -> memberships.accept(new AuthenticatedIdentity("https://identity.example.test","suspended"),"suspended@example.test","Suspended",suspended.token()))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
    }
    @Test void concurrentOwnerDemotionsLeaveOneActiveOwner() throws Exception {
        memberships.role(BOB,id(12),id(1),"MEMBER","OWNER");
        var barrier=new java.util.concurrent.CyclicBarrier(2);
        try(var executor=java.util.concurrent.Executors.newFixedThreadPool(2)) {
            var results=new java.util.ArrayList<java.util.concurrent.Future<String>>();
            for(var actor:java.util.List.of(id(1),id(2))) {
                results.add(executor.submit(() -> {
                    try(var connection=DriverManager.getConnection(System.getenv("AEGIS_DATABASE_URL"),"aegis_runtime",System.getenv("AEGIS_DATABASE_PASSWORD"))) {
                        connection.setAutoCommit(false);
                        try(var statement=connection.createStatement()) {
                            statement.execute("SELECT set_config('aegis.user_id','"+actor+"',true),set_config('aegis.organization_id','"+id(12)+"',true)");
                            barrier.await(10,java.util.concurrent.TimeUnit.SECONDS);
                            try {
                                statement.execute("SELECT aegis_change_organization_role('"+id(12)+"','"+actor+"','OWNER','MEMBER')");
                                connection.commit();return "success";
                            } catch(java.sql.SQLException error) {connection.rollback();return error.getSQLState();}
                        }
                    }
                }));
            }
            var outcomes=new java.util.ArrayList<String>();
            for(var result:results)outcomes.add(result.get(15,java.util.concurrent.TimeUnit.SECONDS));
            assertThat(outcomes).containsExactlyInAnyOrder("success","40001");
        }
    }
    @Autowired com.aegis.environments.EnvironmentService environments;
    @Test void environmentVersionsPreserveHistoryAndRequireSeparateExecutionAuthority() {
        var project=administration.createProject(BOB,id(12),"Environment project");
        var app=environments.application(BOB,id(12),project.id(),null,"API Portal",0);
        var pool=environments.pool(BOB,id(12),project.id(),"Private QA","PRIVATE");
        var config=new com.aegis.environments.EnvironmentService.Configuration("https://portal.example.test/login",java.util.List.of("https://portal.example.test"),java.util.List.of("secret://"+id(12)+"/login"),pool.id());
        var env=environments.save(BOB,id(12),project.id(),app.id(),null,"Production","PRODUCTION",0,config);
        var initial=environments.settings(BOB,id(12),project.id(),app.id(),env.id());
        assertThat(initial.history()).hasSize(1);assertThat(initial.configuration().version()).isEqualTo(1);
        environments.save(BOB,id(12),project.id(),app.id(),env.id(),"Production updated",null,1,config);
        assertThat(environments.settings(BOB,id(12),project.id(),app.id(),env.id()).history()).hasSize(2);
        assertThatThrownBy(()->environments.save(BOB,id(12),project.id(),app.id(),env.id(),"Stale",null,1,config))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThatThrownBy(()->environments.save(BOB,id(12),project.id(),app.id(),env.id(),"Relabeled","STAGING",2,config))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThatThrownBy(()->tenants.organization(BOB,id(12),scope->{authorization.requireEnvironmentExecution(scope,project.id(),app.id(),env.id());return null;}))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
        access.grant(BOB,id(12),project.id(),id(2),null,"EXECUTOR");
        environments.grant(BOB,id(12),project.id(),app.id(),env.id(),id(2),null,"RUN_REQUEST");
        tenants.organization(BOB,id(12),scope->{authorization.requireEnvironmentExecution(scope,project.id(),app.id(),env.id());return null;});
        UUID grant=tenants.organization(BOB,id(12),scope->jdbc.sql("SELECT id FROM environment_grants WHERE environment_id=:env AND permission='RUN_REQUEST'").param("env",env.id()).query(UUID.class).single());
        environments.revoke(BOB,id(12),project.id(),app.id(),env.id(),grant);
        assertThatThrownBy(()->tenants.organization(BOB,id(12),scope->{authorization.requireEnvironmentExecution(scope,project.id(),app.id(),env.id());return null;}))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
        assertThatThrownBy(()->jdbc.sql("UPDATE environment_configuration_versions SET target_url='https://changed.test'").update())
            .isInstanceOf(org.springframework.dao.DataAccessException.class);
        assertThatThrownBy(()->environments.settings(ALICE,id(12),project.id(),app.id(),env.id()))
            .isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
    }
    @Test void unsafeOrCrossOrganizationEnvironmentConfigurationCannotBeSaved() {
        var project=administration.createProject(BOB,id(12),"Validation project");
        var app=environments.application(BOB,id(12),project.id(),null,"Portal",0);
        for(var config:java.util.List.of(
            new com.aegis.environments.EnvironmentService.Configuration("https://user:password@example.test",java.util.List.of("https://example.test"),java.util.List.of(),null),
            new com.aegis.environments.EnvironmentService.Configuration("https://example.test",java.util.List.of("https://other.test"),java.util.List.of(),null),
            new com.aegis.environments.EnvironmentService.Configuration("https://example.test",java.util.List.of("https://example.test"),java.util.List.of("raw-password"),null),
            new com.aegis.environments.EnvironmentService.Configuration("https://example.test",java.util.List.of("https://example.test"),java.util.List.of("secret://"+id(11)+"/login"),null))) {
            assertThatThrownBy(()->environments.save(BOB,id(12),project.id(),app.id(),null,"Invalid","STAGING",0,config))
                .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        }
        assertThat(catalog.environments(BOB,id(12),project.id(),app.id())).isEmpty();
    }
    @Test void failedConfigurationAuditRollsBackRevisionAndSnapshot() throws Exception {
        var project=administration.createProject(BOB,id(12),"Atomic config");
        var app=environments.application(BOB,id(12),project.id(),null,"Portal",0);
        var config=new com.aegis.environments.EnvironmentService.Configuration("https://example.test",java.util.List.of("https://example.test"),java.util.List.of(),null);
        var env=environments.save(BOB,id(12),project.id(),app.id(),null,"Staging","STAGING",0,config);
        try(var connection=admin();var statement=connection.createStatement()) {
            statement.execute("ALTER TABLE audit_events ADD CONSTRAINT reject_config_audit CHECK(action <> 'environment_configuration_versions.insert') NOT VALID");
        }
        try {
            assertThatThrownBy(()->environments.save(BOB,id(12),project.id(),app.id(),env.id(),"Changed",null,1,config))
                .isInstanceOf(org.springframework.dao.DataAccessException.class);
        } finally {
            try(var connection=admin();var statement=connection.createStatement()){statement.execute("ALTER TABLE audit_events DROP CONSTRAINT reject_config_audit");}
        }
        var settings=environments.settings(BOB,id(12),project.id(),app.id(),env.id());
        assertThat(settings.environment().revision()).isEqualTo(1);
        assertThat(settings.environment().name()).isEqualTo("Staging");
        assertThat(settings.history()).hasSize(1);
        UUID grant=tenants.organization(BOB,id(12),scope->jdbc.sql("SELECT id FROM environment_grants WHERE environment_id=:env AND permission='ENVIRONMENT_CONFIGURE'").param("env",env.id()).query(UUID.class).single());
        environments.revoke(BOB,id(12),project.id(),app.id(),env.id(),grant);
        assertThat(environments.settings(BOB,id(12),project.id(),app.id(),env.id()).canConfigure()).isFalse();
        assertThatThrownBy(()->environments.save(BOB,id(12),project.id(),app.id(),env.id(),"Denied",null,1,config))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
    }
    @Autowired com.aegis.library.LibraryService library;
    @Autowired com.aegis.library.KnowledgeService knowledge;
    @Test void knowledgeRequiresIndependentApprovalAndExcludesDraftArchivedAndForeignScopes(){
        libraryRoles();
        var d=knowledge.create(ALICE,id(11),id(21),id(41),new com.aegis.library.KnowledgeService.CreateInput("Payment guide","GUIDE","Declined payments preserve the cart.","fixture"));
        var query=new com.aegis.library.KnowledgeService.RetrieveInput("declined payments");
        assertThat(knowledge.retrieve(ALICE,id(11),id(21),id(41),query)).isEmpty();
        knowledge.transition(ALICE,id(11),id(21),id(41),d.id(),"submit");
        knowledge.transition(CHARLIE,id(11),id(21),id(41),d.id(),"approve");
        assertThat(knowledge.retrieve(ALICE,id(11),id(21),id(41),query)).hasSize(1);
        assertThatThrownBy(()->knowledge.versions(BOB,id(11),id(21),id(41),d.id())).isInstanceOf(RuntimeException.class);
        knowledge.transition(CHARLIE,id(11),id(21),id(41),d.id(),"archive");
        assertThat(knowledge.retrieve(ALICE,id(11),id(21),id(41),query)).isEmpty();
        assertThat(knowledge.versions(ALICE,id(11),id(21),id(41),d.id())).hasSize(1);
    }
    private final AuthenticatedIdentity CHARLIE=new AuthenticatedIdentity("local","charlie");
    private void libraryRoles(){
        access.grant(CHARLIE,id(11),id(21),id(1),null,"AUTHOR");
        access.grant(CHARLIE,id(11),id(21),id(3),null,"REVIEWER");
    }
    private com.aegis.library.LibraryService.Definition definition(String title,java.util.List<UUID> dependencies){
        return new com.aegis.library.LibraryService.Definition("Login",title,"Verify user-visible outcome",java.util.List.of("User exists"),java.util.List.of("Welcome message is visible"),dependencies,"high",null);
    }
    @Test void privateDraftsPublishOnlyAfterExactIndependentReviewAndRemainUnverified(){
        libraryRoles();
        var draft=library.create(ALICE,id(11),id(21),id(41),definition("Successful login",java.util.List.of()),null,null,java.util.List.of());
        assertThat(library.drafts(CHARLIE,id(11),id(21),id(41))).isEmpty();
        assertThat(library.library(ALICE,id(11),id(21),id(41))).isEmpty();
        var submitted=library.submit(ALICE,id(11),id(21),id(41),draft.id(),draft.revision());
        assertThat(library.drafts(CHARLIE,id(11),id(21),id(41))).hasSize(1);
        assertThatThrownBy(()->library.review(CHARLIE,id(11),id(21),id(41),draft.id(),submitted.revision(),"wrong-hash","PUBLISHED","Reviewed"))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        var review=library.review(CHARLIE,id(11),id(21),id(41),draft.id(),submitted.revision(),submitted.definitionHash(),"PUBLISHED","Expected outcome reviewed");
        assertThat(review.caseId()).isNotNull();assertThat(review.createdAt()).isNotEqualTo("now");
        var shared=library.library(ALICE,id(11),id(21),id(41));
        assertThat(shared).hasSize(1);assertThat(shared.getFirst().status()).isEqualTo("draft");
        assertThat(shared.getFirst().stepReadiness()).isEqualTo("needs_preparation");
        assertThatThrownBy(()->library.library(BOB,id(11),id(21),id(41))).isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
        assertThatThrownBy(()->jdbc.sql("UPDATE library_versions SET title='Weakened'").update()).isInstanceOf(org.springframework.dao.DataAccessException.class);
        assertThat(administration.audit(CHARLIE,id(11))).allSatisfy(event->{assertThat(java.util.Objects.toString(event.afterState(),"")).doesNotContain("Welcome message");});
    }
    @Test void reviewRejectsSelfApprovalAndConcurrentDraftEdits(){
        libraryRoles();access.grant(CHARLIE,id(11),id(21),id(1),null,"REVIEWER");
        var draft=library.create(ALICE,id(11),id(21),id(41),definition("Login",java.util.List.of()),null,null,java.util.List.of());
        var submitted=library.submit(ALICE,id(11),id(21),id(41),draft.id(),1);
        assertThatThrownBy(()->library.review(ALICE,id(11),id(21),id(41),draft.id(),submitted.revision(),submitted.definitionHash(),"PUBLISHED","Self review"))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
        var edited=library.edit(ALICE,id(11),id(21),id(41),draft.id(),submitted.revision(),definition("Changed login",java.util.List.of()));
        assertThat(edited.submitted()).isFalse();
        assertThat(library.drafts(CHARLIE,id(11),id(21),id(41))).isEmpty();
        var resubmitted=library.submit(ALICE,id(11),id(21),id(41),draft.id(),edited.revision());
        assertThatThrownBy(()->library.review(CHARLIE,id(11),id(21),id(41),draft.id(),submitted.revision(),submitted.definitionHash(),"PUBLISHED","Stale review"))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        library.review(CHARLIE,id(11),id(21),id(41),draft.id(),resubmitted.revision(),resubmitted.definitionHash(),"CHANGES_REQUESTED","Add negative outcome");
        assertThat(library.reviews(ALICE,id(11),id(21),id(41))).hasSize(1);
        assertThat(library.library(ALICE,id(11),id(21),id(41))).isEmpty();
    }
    private UUID publishLibraryCase(String title,java.util.List<UUID> dependencies){
        var draft=library.create(ALICE,id(11),id(21),id(41),definition(title,dependencies),null,null,java.util.List.of());
        var submitted=library.submit(ALICE,id(11),id(21),id(41),draft.id(),draft.revision());
        return library.review(CHARLIE,id(11),id(21),id(41),draft.id(),submitted.revision(),submitted.definitionHash(),"PUBLISHED","Reviewed expected outcomes").caseId();
    }
    @Test void libraryVersionsRejectLostUpdatesAndDependencyCycles(){
        libraryRoles();UUID first=publishLibraryCase("First",java.util.List.of());UUID second=publishLibraryCase("Second",java.util.List.of(first));
        assertThatThrownBy(()->library.create(ALICE,id(11),id(21),id(41),definition("Cycle",java.util.List.of(second)),first,1L,java.util.List.of()))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        var one=library.create(ALICE,id(11),id(21),id(41),definition("Updated first",java.util.List.of()),first,1L,java.util.List.of());
        var two=library.create(ALICE,id(11),id(21),id(41),definition("Conflicting first",java.util.List.of()),first,1L,java.util.List.of());
        one=library.submit(ALICE,id(11),id(21),id(41),one.id(),one.revision());
        two=library.submit(ALICE,id(11),id(21),id(41),two.id(),two.revision());
        library.review(CHARLIE,id(11),id(21),id(41),one.id(),one.revision(),one.definitionHash(),"PUBLISHED","Reviewed");
        var stale=two;
        assertThatThrownBy(()->library.review(CHARLIE,id(11),id(21),id(41),stale.id(),stale.revision(),stale.definitionHash(),"PUBLISHED","Stale base"))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        var history=library.history(ALICE,id(11),id(21),id(41),first);
        assertThat(history).hasSize(2);assertThat(history.get(1).definition().title()).isEqualTo("First");
        assertThat(history.get(0).definitionHash()).isNotEqualTo(history.get(1).definitionHash());
    }
    @Test void importedDependenciesRequireExplicitMappingAndRepeatedImportIsIdempotent(){
        libraryRoles();UUID dependency=publishLibraryCase("Dependency",java.util.List.of());
        var base=definition("Imported",java.util.List.of());
        var imported=new com.aegis.library.LibraryService.Definition(base.featureName(),base.title(),base.objective(),base.preconditions(),base.expectedResults(),base.dependencies(),base.priority(),"legacy://testapp/imported?sha256="+"a".repeat(64));
        var draft=library.create(ALICE,id(11),id(21),id(41),imported,null,null,java.util.List.of("old_dependency"));
        assertThat(library.create(ALICE,id(11),id(21),id(41),imported,null,null,java.util.List.of("old_dependency")).id()).isEqualTo(draft.id());
        assertThatThrownBy(()->library.submit(ALICE,id(11),id(21),id(41),draft.id(),draft.revision()))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        var mapped=library.resolve(ALICE,id(11),id(21),id(41),draft.id(),draft.revision(),java.util.Map.of("old_dependency",dependency));
        assertThat(mapped.unresolvedDependencies()).isEmpty();assertThat(mapped.definition().dependencies()).containsExactly(dependency);
        var submitted=library.submit(ALICE,id(11),id(21),id(41),draft.id(),mapped.revision());
        library.review(CHARLIE,id(11),id(21),id(41),draft.id(),submitted.revision(),submitted.definitionHash(),"PUBLISHED","Source and dependency mapping reviewed");
        assertThat(library.library(ALICE,id(11),id(21),id(41))).hasSize(2);
    }
    @Test void publicationAuditFailureRollsBackEveryPublicationRecord() throws Exception {
        libraryRoles();var draft=library.create(ALICE,id(11),id(21),id(41),definition("Atomic publication",java.util.List.of()),null,null,java.util.List.of());
        var submitted=library.submit(ALICE,id(11),id(21),id(41),draft.id(),1);
        try(var connection=admin();var statement=connection.createStatement()){statement.execute("ALTER TABLE audit_events ADD CONSTRAINT reject_library_publication CHECK(action <> 'library_versions.insert') NOT VALID");}
        try {
            assertThatThrownBy(()->library.review(CHARLIE,id(11),id(21),id(41),draft.id(),submitted.revision(),submitted.definitionHash(),"PUBLISHED","Reviewed"))
                .isInstanceOf(org.springframework.dao.DataAccessException.class);
        }finally{try(var connection=admin();var statement=connection.createStatement()){statement.execute("ALTER TABLE audit_events DROP CONSTRAINT reject_library_publication");}}
        assertThat(library.library(ALICE,id(11),id(21),id(41))).isEmpty();assertThat(library.reviews(ALICE,id(11),id(21),id(41))).isEmpty();
        assertThat(library.drafts(CHARLIE,id(11),id(21),id(41)).getFirst().submitted()).isTrue();
        library.review(CHARLIE,id(11),id(21),id(41),draft.id(),submitted.revision(),submitted.definitionHash(),"PUBLISHED","Reviewed after retry");
        assertThat(library.library(ALICE,id(11),id(21),id(41))).hasSize(1);
    }
    private java.sql.Connection admin() throws Exception {
        return DriverManager.getConnection(System.getenv("AEGIS_DATABASE_URL"),
            System.getenv("AEGIS_TEST_ADMIN_USER"), System.getenv("AEGIS_TEST_ADMIN_PASSWORD"));
    }

    @Autowired com.aegis.preparation.PreparationService preparation;
    private java.util.List<com.aegis.preparation.PlanValidator.Step> preparedSteps(){return java.util.List.of(
        new com.aegis.preparation.PlanValidator.Step("navigate","","/login",null,null),
        new com.aegis.preparation.PlanValidator.Step("assertVisible","#welcome","",null,1));}
    private com.aegis.preparation.PreparationService.Plan prepare(UUID caseId){
        var definition=library.history(ALICE,id(11),id(21),id(41),caseId).getFirst();
        return preparation.propose(ALICE,id(11),id(21),id(41),caseId,definition.version(),definition.definitionHash(),preparedSteps());
    }
    @Test void preparationRequiresExactIndependentApprovalAndNeverClaimsExecution(){
        libraryRoles();var caseId=publishLibraryCase("Prepared login",java.util.List.of());var plan=prepare(caseId);
        assertThat(plan.decision()).isEqualTo("AWAITING_REVIEW");assertThat(plan.stale()).isFalse();assertThat(plan.schemaVersion()).isEqualTo(1);
        access.grant(CHARLIE,id(11),id(21),id(1),null,"REVIEWER");
        assertThatThrownBy(()->preparation.review(ALICE,id(11),id(21),id(41),caseId,plan.id(),plan.planHash(),"APPROVED","Self review"))
            .isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
        assertThatThrownBy(()->preparation.review(CHARLIE,id(11),id(21),id(41),caseId,plan.id(),"wrong","APPROVED","Wrong snapshot"))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        var approved=preparation.review(CHARLIE,id(11),id(21),id(41),caseId,plan.id(),plan.planHash(),"APPROVED","Assertion coverage reviewed");
        assertThat(approved.decision()).isEqualTo("APPROVED");assertThat(approved.reviewerId()).isEqualTo(id(3));
        assertThat(library.library(ALICE,id(11),id(21),id(41)).getFirst().stepReadiness()).isEqualTo("prepared");
        assertThat(library.library(ALICE,id(11),id(21),id(41)).getFirst().status()).isEqualTo("draft");
        assertThatThrownBy(()->preparation.review(CHARLIE,id(11),id(21),id(41),caseId,plan.id(),plan.planHash(),"CHANGES_REQUESTED","Replay"))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThatThrownBy(()->tenants.organization(ALICE,id(11),scope->jdbc.sql("UPDATE preparation_plans SET steps='[]'::jsonb").update())).isInstanceOf(org.springframework.dao.DataAccessException.class);
        assertThatThrownBy(()->tenants.organization(ALICE,id(11),scope->jdbc.sql("DELETE FROM preparation_reviews").update())).isInstanceOf(org.springframework.dao.DataAccessException.class);
    }
    @Test void preparationPreservesRejectedProposalsAndImmutableHistory(){
        libraryRoles();var caseId=publishLibraryCase("Reviewed steps",java.util.List.of());var first=prepare(caseId);
        preparation.review(CHARLIE,id(11),id(21),id(41),caseId,first.id(),first.planHash(),"CHANGES_REQUESTED","Check the welcome text");
        var second=prepare(caseId);assertThat(second.version()).isEqualTo(2);
        var history=preparation.plans(ALICE,id(11),id(21),id(41),caseId);
        assertThat(history).hasSize(2);assertThat(history.getLast().decision()).isEqualTo("CHANGES_REQUESTED");
        assertThat(history.getLast().note()).isEqualTo("Check the welcome text");
    }
    @Test void preparationPinsTransitiveDependenciesAndInvalidatesOnDefinitionChanges(){
        libraryRoles();var leaf=publishLibraryCase("Leaf",java.util.List.of());var middle=publishLibraryCase("Middle",java.util.List.of(leaf));var root=publishLibraryCase("Root",java.util.List.of(middle));
        var approvedPlan=prepare(root);preparation.review(CHARLIE,id(11),id(21),id(41),root,approvedPlan.id(),approvedPlan.planHash(),"APPROVED","Prerequisites reviewed");
        assertThat(library.library(ALICE,id(11),id(21),id(41)).stream().filter(p->p.caseId().equals(root)).findFirst().orElseThrow().stepReadiness()).isEqualTo("prepared");
        var plan=prepare(root);assertThat(plan.dependencies()).extracting(com.aegis.preparation.PreparationService.Dependency::caseId).containsExactlyInAnyOrder(leaf,middle);
        var draft=library.create(ALICE,id(11),id(21),id(41),definition("Updated leaf",java.util.List.of()),leaf,1L,java.util.List.of());
        draft=library.submit(ALICE,id(11),id(21),id(41),draft.id(),draft.revision());
        library.review(CHARLIE,id(11),id(21),id(41),draft.id(),draft.revision(),draft.definitionHash(),"PUBLISHED","Changed prerequisite");
        assertThat(preparation.plans(ALICE,id(11),id(21),id(41),root)).allMatch(com.aegis.preparation.PreparationService.Plan::stale);
        assertThat(library.library(ALICE,id(11),id(21),id(41)).stream().filter(p->p.caseId().equals(root)).findFirst().orElseThrow().stepReadiness()).isEqualTo("needs_preparation");
        assertThatThrownBy(()->preparation.review(CHARLIE,id(11),id(21),id(41),root,plan.id(),plan.planHash(),"APPROVED","Stale graph"))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThat(prepare(root).dependencies().stream().filter(d->d.caseId().equals(leaf)).findFirst().orElseThrow().definitionVersion()).isEqualTo(2);
    }
    @Test void preparationDoesNotAllowStaleDefinitionInputOrWeakenedCoverage(){
        libraryRoles();var caseId=publishLibraryCase("Exact definition",java.util.List.of());
        assertThatThrownBy(()->preparation.propose(ALICE,id(11),id(21),id(41),caseId,1,"wrong",preparedSteps()))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        var definition=library.history(ALICE,id(11),id(21),id(41),caseId).getFirst();
        assertThatThrownBy(()->preparation.propose(ALICE,id(11),id(21),id(41),caseId,1,definition.definitionHash(),java.util.List.of(
            new com.aegis.preparation.PlanValidator.Step("navigate","","/",null,null),new com.aegis.preparation.PlanValidator.Step("click","#button","",null,null))))
            .isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        assertThat(preparation.plans(ALICE,id(11),id(21),id(41),caseId)).isEmpty();
    }
    @Test void preparationEnforcesTenantProjectAndCsrfBoundaries() throws Exception{
        libraryRoles();var caseId=publishLibraryCase("Scoped plan",java.util.List.of());var plan=prepare(caseId);
        assertThatThrownBy(()->preparation.plans(BOB,id(11),id(21),id(41),caseId)).isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
        assertThatThrownBy(()->preparation.plans(ALICE,id(11),id(21),id(42),caseId)).isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
        assertThat(jdbc.sql("SELECT id FROM preparation_plans").query(UUID.class).list()).isEmpty();
        tenants.organization(BOB,id(12),scope->{assertThat(jdbc.sql("SELECT id FROM preparation_plans").query(UUID.class).list()).isEmpty();return null;});
        mvc.perform(post("/api/organizations/"+id(11)+"/projects/"+id(21)+"/applications/"+id(41)+"/library/cases/"+caseId+"/plans").with(user("alice")).contentType("application/json").content("{}"))
            .andExpect(status().isForbidden());
        try(var connection=admin();var statement=connection.createStatement()){statement.executeUpdate("DELETE FROM project_role_bindings WHERE user_id='"+id(1)+"' AND role='AUTHOR'");}
        assertThatThrownBy(()->prepare(caseId)).isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
    }
    @Test void preparationApprovalAndAuditAreAtomic() throws Exception{
        libraryRoles();var caseId=publishLibraryCase("Atomic preparation",java.util.List.of());var plan=prepare(caseId);
        try(var connection=admin();var statement=connection.createStatement()){statement.execute("ALTER TABLE audit_events ADD CONSTRAINT reject_preparation_review CHECK(action <> 'preparation_reviews.insert') NOT VALID");}
        try{assertThatThrownBy(()->preparation.review(CHARLIE,id(11),id(21),id(41),caseId,plan.id(),plan.planHash(),"APPROVED","Audited approval"))
            .isInstanceOf(org.springframework.dao.DataAccessException.class);}
        finally{try(var connection=admin();var statement=connection.createStatement()){statement.execute("ALTER TABLE audit_events DROP CONSTRAINT reject_preparation_review");}}
        assertThat(preparation.plans(ALICE,id(11),id(21),id(41),caseId).getFirst().decision()).isEqualTo("AWAITING_REVIEW");
        preparation.review(CHARLIE,id(11),id(21),id(41),caseId,plan.id(),plan.planHash(),"APPROVED","Audited approval");
        tenants.organization(CHARLIE,id(11),scope->{
            var metadata=jdbc.sql("SELECT after_state::text FROM audit_events WHERE action LIKE 'preparation_%'").query(String.class).list();
            assertThat(metadata).hasSize(2);assertThat(String.join("",metadata)).doesNotContain("#welcome","Audited approval","/login");return null;});
    }

    @Autowired com.aegis.execution.ExecutionService executions;
    private record ExecutionFixture(UUID plan,UUID environment,UUID pool,com.aegis.execution.ExecutionService.Credential credential){}
    private ExecutionFixture executionFixture(){
        libraryRoles();access.grant(CHARLIE,id(11),id(21),id(3),null,"EXECUTOR");access.grant(CHARLIE,id(11),id(21),id(3),null,"ADMINISTRATOR");
        var pool=environments.pool(CHARLIE,id(11),id(21),"Local runner","HOSTED");
        var environment=environments.save(CHARLIE,id(11),id(21),id(41),null,"Local checkout","DEVELOPMENT",0,new com.aegis.environments.EnvironmentService.Configuration("http://127.0.0.1:4001/checkout",java.util.List.of("http://127.0.0.1:4001"),java.util.List.of(),pool.id()));
        environments.grant(CHARLIE,id(11),id(21),id(41),environment.id(),id(3),null,"RUN_REQUEST");
        environments.grant(CHARLIE,id(11),id(21),id(41),environment.id(),id(3),null,"RUN_CANCEL_OWN");
        var test=publishLibraryCase("Execution fixture",java.util.List.of());var plan=prepare(test);
        preparation.review(CHARLIE,id(11),id(21),id(41),test,plan.id(),plan.planHash(),"APPROVED","Execution fixture reviewed");
        return new ExecutionFixture(plan.id(),environment.id(),pool.id(),executions.credential(CHARLIE,id(11),id(21),pool.id()));
    }
    private com.aegis.execution.ExecutionService.Run queue(ExecutionFixture fixture,UUID key){return executions.request(CHARLIE,id(11),id(21),id(41),fixture.plan(),fixture.environment(),key);}
    @Test void executionQueueIsIdempotentLeasedAndImmutable(){
        var fixture=executionFixture();UUID key=UUID.randomUUID();var run=queue(fixture,key);assertThat(queue(fixture,key).id()).isEqualTo(run.id());
        var json=tools.jackson.databind.json.JsonMapper.builder().build();var claimed=json.readTree(executions.claim(fixture.credential().token()));UUID lease=UUID.fromString(claimed.get("leaseId").asString());
        assertThat(executions.claim(fixture.credential().token())).isNull();assertThat(executions.alive(fixture.credential().token(),run.id(),lease)).isTrue();
        assertThatThrownBy(()->executions.finish(fixture.credential().token(),run.id(),lease,"{\"status\":\"PASSED\",\"steps\":[]}" )).isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        String result="{\"status\":\"PASSED\",\"durationMs\":42,\"steps\":[{\"step\":1,\"status\":\"PASSED\"},{\"step\":2,\"status\":\"PASSED\"}]}";
        assertThat(executions.finish(fixture.credential().token(),run.id(),lease,result)).isTrue();assertThat(executions.finish(fixture.credential().token(),run.id(),lease,result)).isFalse();
        assertThat(executions.runs(CHARLIE,id(11),id(21),id(41)).getFirst().status()).isEqualTo("PASSED");
        assertThatThrownBy(()->jdbc.sql("UPDATE execution_runs SET status='PASSED'").update()).isInstanceOf(org.springframework.dao.DataAccessException.class);
        assertThatThrownBy(()->executions.runs(BOB,id(11),id(21),id(41))).isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
    }
    @Test void executionCancellationAndLeaseLossRejectLateCompletion() throws Exception{
        var fixture=executionFixture();var run=queue(fixture,UUID.randomUUID());var json=tools.jackson.databind.json.JsonMapper.builder().build();var job=json.readTree(executions.claim(fixture.credential().token()));UUID lease=UUID.fromString(job.get("leaseId").asString());
        assertThat(executions.cancel(CHARLIE,id(11),id(21),id(41),run.id())).isTrue();assertThat(executions.alive(fixture.credential().token(),run.id(),lease)).isFalse();assertThat(executions.finish(fixture.credential().token(),run.id(),lease,"{\"status\":\"ERROR\",\"steps\":[]}")).isFalse();
        var second=queue(fixture,UUID.randomUUID());job=json.readTree(executions.claim(fixture.credential().token()));UUID secondLease=UUID.fromString(job.get("leaseId").asString());
        try(var connection=admin();var statement=connection.createStatement()){statement.executeUpdate("UPDATE execution_runs SET lease_until=now()-interval '1 second' WHERE id='"+second.id()+"'");}
        assertThat(executions.finish(fixture.credential().token(),second.id(),secondLease,"{\"status\":\"ERROR\",\"steps\":[]}")).isFalse();assertThat(executions.runs(CHARLIE,id(11),id(21),id(41)).getFirst().status()).isEqualTo("LOST");
    }
    @Test void runnerCredentialsArePoolScopedAndRevocable(){
        var fixture=executionFixture();queue(fixture,UUID.randomUUID());var other=environments.pool(CHARLIE,id(11),id(21),"Different pool","PRIVATE");var token=executions.credential(CHARLIE,id(11),id(21),other.id());assertThat(executions.claim(token.token())).isNull();
        executions.revoke(CHARLIE,id(11),id(21),fixture.credential().id());assertThatThrownBy(()->executions.claim(fixture.credential().token())).isInstanceOf(org.springframework.dao.DataAccessException.class);
    }
    @Test void runnerEndpointsRequireCredentialsAndBrowserMutationsStillRequireCsrf() throws Exception{
        mvc.perform(post("/internal/runner/claim")).andExpect(status().isUnauthorized());mvc.perform(post("/internal/runner/claim").header("Authorization","Bearer "+"x".repeat(43))).andExpect(status().isUnauthorized());
        var fixture=executionFixture();mvc.perform(post("/api/organizations/"+id(11)+"/projects/"+id(21)+"/applications/"+id(41)+"/runs").with(user("alice")).contentType("application/json").content("{}")).andExpect(status().isForbidden());
        assertThatThrownBy(()->executions.request(ALICE,id(11),id(21),id(41),fixture.plan(),fixture.environment(),UUID.randomUUID())).isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
    }

    @Test void queuedExecutionRechecksRevokedEnvironmentGrants() throws Exception{
        var fixture=executionFixture();queue(fixture,UUID.randomUUID());
        try(var connection=admin();var statement=connection.createStatement()){statement.executeUpdate("DELETE FROM environment_grants WHERE environment_id='"+fixture.environment()+"' AND permission='RUN_REQUEST'");}
        assertThat(executions.claim(fixture.credential().token())).isNull();assertThat(executions.runs(CHARLIE,id(11),id(21),id(41)).getFirst().status()).isEqualTo("ERROR");
        assertThat(jdbc.sql("SELECT id FROM execution_runs").query(UUID.class).list()).isEmpty();
    }

    @Autowired com.aegis.library.DesignChatService designChat;
    @Test void designConversationsArePrivateAcrossUsersAndApplications() throws Exception {
        libraryRoles();var chat=designChat.create(ALICE,id(11),id(21),id(41),"Checkout sample",true);
        assertThat(chat.proposals()).hasSize(3);assertThat(chat.provider()).isEqualTo("demo");
        assertThat(designChat.list(CHARLIE,id(11),id(21),id(41))).isEmpty();
        assertThatThrownBy(()->designChat.get(CHARLIE,id(11),id(21),id(41),chat.id())).isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
        assertThatThrownBy(()->designChat.get(ALICE,id(11),id(21),id(42),chat.id())).isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
        assertThatThrownBy(()->designChat.get(BOB,id(11),id(21),id(41),chat.id())).isInstanceOf(com.aegis.tenancy.ResourceNotFoundException.class);
        tenants.organization(CHARLIE,id(11),scope->{assertThat(jdbc.sql("SELECT count(*) FROM design_chat_sessions").query(Long.class).single()).isZero();return null;});
        assertThat(designChat.create(ALICE,id(11),id(21),id(41),"Same example",true).id()).isEqualTo(chat.id());
        assertThat(library.drafts(ALICE,id(11),id(21),id(41))).isEmpty();
    }
    @Test void assistantSavesOnlyExplicitPrivateDraftWithOriginalProvenance() throws Exception {
        libraryRoles();var chat=designChat.create(ALICE,id(11),id(21),id(41),"Sample",true);var proposal=chat.proposals().getFirst();
        var input=new com.aegis.library.LibraryService.Definition("Checkout","Human edited title",proposal.definition().objective(),proposal.definition().preconditions(),proposal.definition().expectedResults(),java.util.List.of(),"critical",null);
        var saved=designChat.save(ALICE,id(11),id(21),id(41),chat.id(),proposal.id(),chat.revision(),input);
        assertThat(saved.proposals().getFirst().definition().title()).isEqualTo(proposal.definition().title());
        assertThat(saved.proposals().getFirst().savedDefinition().title()).isEqualTo("Human edited title");
        var draft=library.drafts(ALICE,id(11),id(21),id(41)).getFirst();
        assertThat(draft.definition().sourceReference()).isEqualTo("aegis:design-chat:"+chat.id()+":"+proposal.id());
        assertThat(draft.submitted()).isFalse();assertThat(library.library(ALICE,id(11),id(21),id(41))).isEmpty();
        designChat.save(ALICE,id(11),id(21),id(41),chat.id(),proposal.id(),chat.revision(),input);
        assertThat(library.drafts(ALICE,id(11),id(21),id(41))).hasSize(1);
        assertThat(library.drafts(CHARLIE,id(11),id(21),id(41))).isEmpty();
    }
    @Test void assistantRejectsStaleChangesAndRequiresAuthorPermissionAndCsrf() throws Exception {
        libraryRoles();var chat=designChat.create(ALICE,id(11),id(21),id(41),"Design",false);
        var sent=designChat.send(ALICE,id(11),id(21),id(41),chat.id(),chat.revision(),"Cover checkout and declined payments");
        assertThat(sent.messages()).hasSize(2);assertThat(sent.revision()).isEqualTo(2);
        assertThatThrownBy(()->designChat.send(ALICE,id(11),id(21),id(41),chat.id(),chat.revision(),"Duplicate orders")).isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        var proposal=sent.proposals().getFirst();
        assertThatThrownBy(()->designChat.save(ALICE,id(11),id(21),id(41),chat.id(),proposal.id(),chat.revision(),proposal.definition())).isInstanceOf(org.springframework.web.server.ResponseStatusException.class);
        String path="/api/organizations/"+id(11)+"/projects/"+id(21)+"/applications/"+id(41)+"/design-chat/sessions";
        mvc.perform(post(path).with(user("alice")).contentType("application/json").content("{\"title\":\"No CSRF\"}")).andExpect(status().isForbidden());
        try(var connection=admin();var statement=connection.createStatement()){statement.executeUpdate("DELETE FROM project_role_bindings WHERE user_id='"+id(1)+"' AND role='AUTHOR'");}
        assertThatThrownBy(()->designChat.list(ALICE,id(11),id(21),id(41))).isInstanceOf(org.springframework.security.access.AccessDeniedException.class);
    }
    @Test void assistantDraftAndConversationLinkRollbackTogether() throws Exception {
        libraryRoles();var chat=designChat.create(ALICE,id(11),id(21),id(41),"Atomic sample",true);var proposal=chat.proposals().getFirst();
        try(var connection=admin();var statement=connection.createStatement()){statement.execute("ALTER TABLE audit_events ADD CONSTRAINT reject_chat_update CHECK(action <> 'design_chat_sessions.update') NOT VALID");}
        try{assertThatThrownBy(()->designChat.save(ALICE,id(11),id(21),id(41),chat.id(),proposal.id(),chat.revision(),proposal.definition())).isInstanceOf(org.springframework.dao.DataAccessException.class);}
        finally{try(var connection=admin();var statement=connection.createStatement()){statement.execute("ALTER TABLE audit_events DROP CONSTRAINT reject_chat_update");}}
        assertThat(library.drafts(ALICE,id(11),id(21),id(41))).isEmpty();
        assertThat(designChat.get(ALICE,id(11),id(21),id(41),chat.id()).proposals().getFirst().draftId()).isNull();
    }
}
