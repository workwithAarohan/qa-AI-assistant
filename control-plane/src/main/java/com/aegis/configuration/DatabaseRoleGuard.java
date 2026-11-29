package com.aegis.configuration;

import org.springframework.boot.ApplicationArguments;
import org.springframework.boot.ApplicationRunner;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

@Component
public class DatabaseRoleGuard implements ApplicationRunner {
    private final JdbcClient jdbc;
    public DatabaseRoleGuard(JdbcClient jdbc) { this.jdbc = jdbc; }
    @Override
    public void run(ApplicationArguments arguments) {
        boolean unsafe = jdbc.sql("""
            SELECT r.rolsuper OR r.rolbypassrls OR (
              SELECT count(*) <> 10 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname IN (
                'app_users', 'organizations', 'organization_memberships', 'teams', 'team_memberships',
                'projects', 'project_role_bindings', 'applications', 'environments', 'environment_grants')
            ) OR EXISTS (
              SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind = 'r' AND (
                pg_has_role(current_user, c.relowner, 'MEMBER') OR NOT c.relrowsecurity OR NOT c.relforcerowsecurity)
              AND c.relname <> 'flyway_schema_history'
            ) FROM pg_roles r WHERE r.rolname = current_user
            """).query(Boolean.class).single();
        if (unsafe) throw new IllegalStateException("Tenant schema must be migrated; runtime must enforce RLS, must not own tenant tables, and must not bypass RLS");
    }
}
