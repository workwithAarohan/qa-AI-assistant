package com.aegis.tenancy;

import com.aegis.identity.AuthenticatedIdentity;
import java.util.UUID;
import java.util.function.Function;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

@Component
public class TenantTransactions {
    private final JdbcClient jdbc;
    private final TransactionTemplate transaction;

    public TenantTransactions(JdbcClient jdbc, TransactionTemplate transaction) {
        this.jdbc = jdbc;
        this.transaction = transaction;
    }

    public <T> T identity(AuthenticatedIdentity identity, Function<UUID, T> work) {
        if (TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Tenant scope must own its transaction; nested scope changes are forbidden");
        }
        return transaction.execute(status -> {
            set("aegis.issuer", identity.issuer());
            set("aegis.subject", identity.subject());
            // Every transaction begins with empty actor and organization scope.
            set("aegis.user_id", "");
            set("aegis.organization_id", "");
            UUID user = jdbc.sql("SELECT id FROM app_users WHERE issuer = :issuer AND subject = :subject AND active")
                    .param("issuer", identity.issuer()).param("subject", identity.subject())
                    .query(UUID.class).optional().orElseThrow(() -> new AccessDeniedException("Account is not provisioned"));
            set("aegis.user_id", user.toString());
            return work.apply(user);
        });
    }

    public <T> T organization(AuthenticatedIdentity identity, UUID organizationId, Function<TenantScope, T> work) {
        return identity(identity, user -> {
            boolean member = jdbc.sql("""
                    SELECT EXISTS(SELECT 1 FROM organization_memberships m JOIN organizations o ON o.id = m.organization_id
                    WHERE m.organization_id = :organization AND m.user_id = :user AND m.active AND o.active)
                    """).param("organization", organizationId).param("user", user).query(Boolean.class).single();
            if (!member) throw new ResourceNotFoundException();
            set("aegis.organization_id", organizationId.toString());
            return work.apply(new TenantScope(user, organizationId));
        });
    }

    private void set(String name, String value) {
        jdbc.sql("SELECT set_config(:name, :value, true)").param("name", name).param("value", value).query(String.class).single();
    }
}
