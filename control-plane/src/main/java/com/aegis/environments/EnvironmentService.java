package com.aegis.environments;

import com.aegis.identity.AuthenticatedIdentity;
import com.aegis.tenancy.*;
import com.aegis.authorization.*;
import java.util.*;
import java.net.URI;
import java.util.function.Function;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Service;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.security.access.AccessDeniedException;

@Service
public class EnvironmentService {
    public record Resource(UUID id,String name,long revision) {}
    public record Pool(UUID id,String name,String mode) {}
    public record Environment(UUID id,String name,String classification,long revision) {}
    public record Configuration(String targetUrl,List<String> allowedOrigins,List<String> secretReferences,UUID runnerPoolId) {}
    public record Version(UUID id,long version,String targetUrl,List<String> allowedOrigins,List<String> secretReferences,UUID runnerPoolId,UUID createdBy,String createdAt) {}
    public record Settings(Environment environment,Version configuration,List<Version> history,boolean canConfigure) {}
    private final TenantTransactions tenants;private final AuthorizationService authorization;private final JdbcClient jdbc;
    public EnvironmentService(TenantTransactions tenants,AuthorizationService authorization,JdbcClient jdbc) {this.tenants=tenants;this.authorization=authorization;this.jdbc=jdbc;}
    private <T> T project(AuthenticatedIdentity identity,UUID org,UUID project,Function<TenantScope,T> work) {
        return tenants.organization(identity,org,scope->{authorization.require(scope,project,Permission.PROJECT_ADMINISTER);return work.apply(scope);});
    }
    private String name(String value) {if(value==null||value.isBlank()||value.strip().length()>120)throw bad("Name needs 1 to 120 characters");return value.strip();}
    private ResponseStatusException bad(String message){return new ResponseStatusException(HttpStatus.BAD_REQUEST,message);}
    private URI url(String value) {
        try {
            URI uri=URI.create(value);
            if(!Set.of("http","https").contains(uri.getScheme())||uri.getHost()==null||uri.getUserInfo()!=null||uri.getQuery()!=null||uri.getFragment()!=null||uri.getPort()>65535||uri.getPort()==0)throw bad("Use an HTTP(S) URL without credentials, query or fragment");
            return uri;
        } catch(IllegalArgumentException | NullPointerException error){throw bad("Invalid URL");}
    }
    private String origin(URI uri) {
        int port=uri.getPort();if((uri.getScheme().equals("https")&&port==443)||(uri.getScheme().equals("http")&&port==80))port=-1;
        try{return new URI(uri.getScheme(),null,uri.getHost().toLowerCase(Locale.ROOT),port,null,null,null).toASCIIString();}
        catch(java.net.URISyntaxException impossible){throw bad("Invalid origin");}
    }
    private Configuration validate(UUID org,UUID project,Configuration input) {
        if(input==null||input.targetUrl()==null||input.targetUrl().length()>2048)throw bad("Target URL required");
        URI target=url(input.targetUrl());
        if(input.allowedOrigins()==null||input.allowedOrigins().isEmpty()||input.allowedOrigins().size()>50)throw bad("Supply 1 to 50 allowed origins");
        var origins=new LinkedHashSet<String>();
        for(String item:input.allowedOrigins()) {URI uri=url(item);if(uri.getPath()!=null&&!uri.getPath().isEmpty()&&!uri.getPath().equals("/"))throw bad("Allowed origins cannot contain paths");origins.add(origin(uri));}
        if(!origins.contains(origin(target)))throw bad("Target URL origin must be allowed");
        var refs=input.secretReferences()==null?List.<String>of():input.secretReferences();
        if(refs.size()>50||refs.stream().anyMatch(ref->ref==null||!ref.matches("secret://"+org+"/[A-Za-z0-9/_-]{1,128}")))throw bad("Use organization-scoped secret:// references, never secret values");
        if(input.runnerPoolId()!=null&&!jdbc.sql("SELECT EXISTS(SELECT 1 FROM runner_pools WHERE organization_id=:org AND project_id=:project AND id=:id)").param("org",org).param("project",project).param("id",input.runnerPoolId()).query(Boolean.class).single())throw new ResourceNotFoundException();
        return new Configuration(target.toASCIIString(),List.copyOf(origins),List.copyOf(new LinkedHashSet<>(refs)),input.runnerPoolId());
    }
    private void application(UUID org,UUID project,UUID app) {
        if(!jdbc.sql("SELECT EXISTS(SELECT 1 FROM applications WHERE organization_id=:org AND project_id=:project AND id=:app)").param("org",org).param("project",project).param("app",app).query(Boolean.class).single())throw new ResourceNotFoundException();
    }
    private Environment environment(UUID org,UUID project,UUID app,UUID env) {
        return jdbc.sql("SELECT id,name,classification,revision FROM environments WHERE organization_id=:org AND project_id=:project AND application_id=:app AND id=:env")
            .param("org",org).param("project",project).param("app",app).param("env",env).query(Environment.class).optional().orElseThrow(ResourceNotFoundException::new);
    }
    public Resource application(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,String input,long revision) {
        String name=name(input);
        return project(identity,org,project,scope->{
            if(app==null)return jdbc.sql("INSERT INTO applications(organization_id,project_id,id,name) VALUES (:org,:project,:id,:name) RETURNING id,name,revision")
                .param("org",org).param("project",project).param("id",UUID.randomUUID()).param("name",name).query(Resource.class).single();
            application(org,project,app);
            return jdbc.sql("UPDATE applications SET name=:name,revision=revision+1 WHERE organization_id=:org AND project_id=:project AND id=:app AND revision=:revision RETURNING id,name,revision")
                .param("org",org).param("project",project).param("app",app).param("name",name).param("revision",revision).query(Resource.class).optional().orElseThrow(()->new ResponseStatusException(HttpStatus.CONFLICT,"Reload application before saving"));
        });
    }
    public List<Pool> pools(AuthenticatedIdentity identity,UUID org,UUID project) {
        return project(identity,org,project,scope->jdbc.sql("SELECT id,name,mode FROM runner_pools WHERE organization_id=:org AND project_id=:project ORDER BY name,id").param("org",org).param("project",project).query(Pool.class).list());
    }
    public Pool pool(AuthenticatedIdentity identity,UUID org,UUID project,String input,String mode) {
        String name=name(input);if(mode==null||!Set.of("HOSTED","PRIVATE").contains(mode))throw bad("Unknown runner mode");
        return project(identity,org,project,scope->jdbc.sql("INSERT INTO runner_pools(organization_id,project_id,id,name,mode) VALUES(:org,:project,:id,:name,:mode) RETURNING id,name,mode")
            .param("org",org).param("project",project).param("id",UUID.randomUUID()).param("name",name).param("mode",mode).query(Pool.class).single());
    }
    public Environment save(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID env,String input,String classification,long revision,Configuration configuration) {
        String name=name(input);
        return project(identity,org,project,scope->{
            application(org,project,app);Configuration config=validate(org,project,configuration);
            Environment saved;
            if(env==null) {
                if(classification==null||!Set.of("DEVELOPMENT","STAGING","PRODUCTION").contains(classification))throw bad("Unknown environment classification");
                UUID id=UUID.randomUUID();
                saved=jdbc.sql("INSERT INTO environments(organization_id,project_id,application_id,id,name,classification) VALUES(:org,:project,:app,:id,:name,:classification) RETURNING id,name,classification,revision")
                    .param("org",org).param("project",project).param("app",app).param("id",id).param("name",name).param("classification",classification).query(Environment.class).single();
                insertGrant(org,project,app,id,scope.userId(),null,"ENVIRONMENT_CONFIGURE");
            } else {
                Environment current=environment(org,project,app,env);
                if(classification!=null&&!classification.equals(current.classification()))throw bad("Environment classification cannot be changed");
                boolean configure=jdbc.sql("SELECT EXISTS(SELECT 1 FROM environment_grants WHERE organization_id=:org AND project_id=:project AND application_id=:app AND environment_id=:env AND permission='ENVIRONMENT_CONFIGURE' AND (user_id=:user OR team_id IN(SELECT team_id FROM team_memberships WHERE organization_id=:org AND user_id=:user)))")
                    .param("org",org).param("project",project).param("app",app).param("env",env).param("user",scope.userId()).query(Boolean.class).single();
                if(!configure)throw new AccessDeniedException("Explicit environment configuration grant required");
                saved=jdbc.sql("UPDATE environments SET name=:name,revision=revision+1 WHERE organization_id=:org AND project_id=:project AND application_id=:app AND id=:env AND revision=:revision RETURNING id,name,classification,revision")
                    .param("org",org).param("project",project).param("app",app).param("env",env).param("name",name).param("revision",revision).query(Environment.class).optional().orElseThrow(()->new ResponseStatusException(HttpStatus.CONFLICT,"Reload environment before saving"));
            }
            jdbc.sql("INSERT INTO environment_configuration_versions(organization_id,project_id,application_id,environment_id,id,version,target_url,allowed_origins,secret_references,runner_pool_id,created_by) VALUES(:org,:project,:app,:env,:id,:version,:url,:origins,:secrets,:pool,:actor)")
                .param("org",org).param("project",project).param("app",app).param("env",saved.id()).param("id",UUID.randomUUID()).param("version",saved.revision()).param("url",config.targetUrl())
                .param("origins",config.allowedOrigins().toArray(String[]::new),java.sql.Types.ARRAY).param("secrets",config.secretReferences().toArray(String[]::new),java.sql.Types.ARRAY)
                .param("pool",config.runnerPoolId(),java.sql.Types.OTHER).param("actor",scope.userId()).update();
            return saved;
        });
    }
    private final RowMapper<Version> versionMapper=(row,index)->new Version(row.getObject("id",UUID.class),row.getLong("version"),row.getString("target_url"),List.of((String[])row.getArray("allowed_origins").getArray()),List.of((String[])row.getArray("secret_references").getArray()),row.getObject("runner_pool_id",UUID.class),row.getObject("created_by",UUID.class),row.getString("created_at"));
    public Settings settings(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID env) {
        return project(identity,org,project,scope->{
            Environment environment=environment(org,project,app,env);
            List<Version> history=jdbc.sql("SELECT * FROM environment_configuration_versions WHERE organization_id=:org AND project_id=:project AND application_id=:app AND environment_id=:env ORDER BY version DESC")
                .param("org",org).param("project",project).param("app",app).param("env",env).query(versionMapper).list();
            boolean canConfigure=jdbc.sql("SELECT aegis_environment_configure(:org,:project,:app,:env)").param("org",org).param("project",project).param("app",app).param("env",env).query(Boolean.class).single();
            return new Settings(environment,history.isEmpty()?null:history.getFirst(),history,canConfigure);
        });
    }
    public String subjects(AuthenticatedIdentity identity,UUID org,UUID project) {
        return project(identity,org,project,scope->jdbc.sql("SELECT aegis_environment_subjects(:org,:project)::text").param("org",org).param("project",project).query(String.class).single());
    }
    private boolean insertGrant(UUID org,UUID project,UUID app,UUID env,UUID user,UUID team,String permission) {
        return jdbc.sql("INSERT INTO environment_grants(organization_id,project_id,application_id,environment_id,id,user_id,team_id,permission) VALUES(:org,:project,:app,:env,:id,:user,:team,:permission) ON CONFLICT DO NOTHING")
            .param("org",org).param("project",project).param("app",app).param("env",env).param("id",UUID.randomUUID()).param("user",user,java.sql.Types.OTHER).param("team",team,java.sql.Types.OTHER).param("permission",permission).update()>0;
    }
    public boolean grant(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID env,UUID user,UUID team,String permission) {
        if(permission==null||!Set.of("RUN_REQUEST","RUN_CANCEL_OWN","RUN_CANCEL_ANY","ENVIRONMENT_CONFIGURE").contains(permission))throw bad("Unknown permission");
        return project(identity,org,project,scope->{
            environment(org,project,app,env);
            if(!jdbc.sql("SELECT aegis_environment_subject_valid(:org,:project,:user,:team)").param("org",org).param("project",project).param("user",user,java.sql.Types.OTHER).param("team",team,java.sql.Types.OTHER).query(Boolean.class).single())throw new ResourceNotFoundException();
            return insertGrant(org,project,app,env,user,team,permission);
        });
    }
    public String grants(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID env) {
        return project(identity,org,project,scope->{environment(org,project,app,env);return jdbc.sql("SELECT aegis_environment_grants(:org,:project,:app,:env)::text").param("org",org).param("project",project).param("app",app).param("env",env).query(String.class).single();});
    }
    public boolean revoke(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID env,UUID grant) {
        return project(identity,org,project,scope->{environment(org,project,app,env);return jdbc.sql("SELECT aegis_revoke_environment_grant(:org,:project,:app,:env,:grant)").param("org",org).param("project",project).param("app",app).param("env",env).param("grant",grant).query(Boolean.class).single();});
    }
}
