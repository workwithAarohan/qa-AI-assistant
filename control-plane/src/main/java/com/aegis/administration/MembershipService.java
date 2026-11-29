package com.aegis.administration;

import com.aegis.identity.AuthenticatedIdentity;
import com.aegis.tenancy.TenantTransactions;
import java.util.*;
import java.security.*;
import java.nio.charset.StandardCharsets;
import java.util.function.Supplier;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

@Service
public class MembershipService {
    public record Invitation(UUID id,String token) {
        @Override public String toString() {return "Invitation[id="+id+",token=REDACTED]";}
    }
    private final JdbcClient jdbc; private final TenantTransactions tenants; private final TransactionTemplate transaction;
    private final SecureRandom random=new SecureRandom();
    public MembershipService(JdbcClient jdbc,TenantTransactions tenants,TransactionTemplate transaction) {
        this.jdbc=jdbc;this.tenants=tenants;this.transaction=transaction;
    }
    public static String email(String value) {
        if(value==null || value.length()>254 || !value.strip().matches("[^\\s@]+@[^\\s@]+\\.[^\\s@]+"))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"A valid email address is required");
        return value.strip().toLowerCase(Locale.ROOT);
    }
    public String directory(AuthenticatedIdentity identity,UUID org) {
        return translate(() -> tenants.organization(identity,org,scope -> jdbc.sql("SELECT aegis_membership_directory(:org)::text").param("org",org).query(String.class).single()));
    }
    public Invitation invite(AuthenticatedIdentity identity,UUID org,String address) {
        String normalized=email(address);byte[] bytes=new byte[32];random.nextBytes(bytes);
        String token=Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);UUID id=UUID.randomUUID();
        return translate(() -> tenants.organization(identity,org,scope -> {
            jdbc.sql("SELECT aegis_create_invitation(:org,:id,:email,:hash)").param("org",org).param("id",id)
                .param("email",normalized).param("hash",hash(token)).query(Object.class).single();
            return new Invitation(id,token);
        }));
    }
    public boolean revoke(AuthenticatedIdentity identity,UUID org,UUID invitation) {
        return translate(() -> tenants.organization(identity,org,scope -> jdbc.sql("SELECT aegis_revoke_invitation(:org,:invitation)")
            .param("org",org).param("invitation",invitation).query(Boolean.class).single()));
    }
    public void role(AuthenticatedIdentity identity,UUID org,UUID person,String expected,String desired) {
        if(expected==null || desired==null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Current and desired roles are required");
        translate(() -> tenants.organization(identity,org,scope -> jdbc.sql("SELECT aegis_change_organization_role(:org,:person,:expected,:desired)")
            .param("org",org).param("person",person).param("expected",expected).param("desired",desired).query(Object.class).single()));
    }
    // Only call with identity/email claims obtained from the verified OIDC principal, never request fields.
    public UUID accept(AuthenticatedIdentity identity,String verifiedEmail,String displayName,String token) {
        if(token==null || !token.matches("[A-Za-z0-9_-]{43}")) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invitation unavailable");
        String normalized=email(verifiedEmail);
        if(TransactionSynchronizationManager.isActualTransactionActive()) throw new IllegalStateException("Onboarding must own its transaction");
        return translate(() -> transaction.execute(status -> {
            set("aegis.issuer",identity.issuer());set("aegis.subject",identity.subject());
            set("aegis.user_id","");set("aegis.organization_id","");set("aegis.verified_email",normalized);
            return jdbc.sql("SELECT aegis_accept_invitation(:hash,:issuer,:subject,:email,:name)")
                .param("hash",hash(token)).param("issuer",identity.issuer()).param("subject",identity.subject())
                .param("email",normalized).param("name",displayName==null?normalized:displayName.substring(0,Math.min(displayName.length(),200)))
                .query(UUID.class).single();
        }));
    }
    private void set(String name,String value) {jdbc.sql("SELECT set_config(:name,:value,true)").param("name",name).param("value",value).query(String.class).single();}
    private static String hash(String token) {
        try {return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.UTF_8)));}
        catch(NoSuchAlgorithmException impossible) {throw new IllegalStateException(impossible);}
    }
    private <T> T translate(Supplier<T> work) {
        try {return work.get();} catch(DataAccessException error) {
            Throwable cause=error;
            while(cause!=null) {
                if(cause instanceof java.sql.SQLException sql) {
                    if("42501".equals(sql.getSQLState())) throw new AccessDeniedException("Membership operation not permitted");
                    if("40001".equals(sql.getSQLState()) || "23505".equals(sql.getSQLState()))
                        throw new ResponseStatusException(HttpStatus.CONFLICT,"Membership changed or last owner would be removed; reload before retrying");
                    if("22023".equals(sql.getSQLState())) throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invitation unavailable or invalid role");
                }
                cause=cause.getCause();
            }
            throw error;
        }
    }
}
