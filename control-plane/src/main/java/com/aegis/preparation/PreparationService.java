package com.aegis.preparation;

import com.aegis.authorization.*;
import com.aegis.identity.AuthenticatedIdentity;
import com.aegis.tenancy.*;
import java.util.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.function.Function;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Service;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.security.access.AccessDeniedException;
import tools.jackson.databind.json.JsonMapper;

@Service
public class PreparationService {
    public record Dependency(UUID caseId,long definitionVersion,String definitionHash) {}
    public record Plan(UUID id,UUID caseId,long definitionVersion,String definitionHash,long version,UUID authorId,int schemaVersion,List<PlanValidator.Step> steps,List<Dependency> dependencies,String planHash,String decision,UUID reviewerId,String note,String createdAt,boolean stale) {}
    private record Definition(long version,String hash,List<String> expected,List<UUID> dependencies) {}
    private record HashInput(int schemaVersion,UUID organization,UUID project,UUID application,UUID caseId,long definitionVersion,String definitionHash,List<PlanValidator.Step> steps,List<Dependency> dependencies) {}
    private static final String SCOPE="organization_id=:org AND project_id=:project AND application_id=:app";
    private final JdbcClient jdbc;private final TenantTransactions tenants;private final AuthorizationService authorization;
    private final JsonMapper json=JsonMapper.builder().build();
    public PreparationService(JdbcClient jdbc,TenantTransactions tenants,AuthorizationService authorization){this.jdbc=jdbc;this.tenants=tenants;this.authorization=authorization;}
    private JdbcClient.StatementSpec query(String sql,UUID org,UUID project,UUID app){return jdbc.sql(sql).param("org",org).param("project",project).param("app",app);}
    private ResponseStatusException conflict(){return new ResponseStatusException(HttpStatus.CONFLICT,"The definition, dependencies, or plan review changed. Reload before preparing or approving.");}
    private <T>T scope(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,Permission permission,Function<TenantScope,T> work){
        return tenants.organization(identity,org,actor->{authorization.require(actor,project,permission);
            if(!query("SELECT EXISTS(SELECT 1 FROM applications WHERE organization_id=:org AND project_id=:project AND id=:app)",org,project,app).query(Boolean.class).single())throw new ResourceNotFoundException();return work.apply(actor);});
    }
    private void lock(UUID org,UUID project,UUID app){query("SELECT pg_advisory_xact_lock(hashtextextended(:org::text||:project::text||:app::text,0))",org,project,app).query(Object.class).single();}
    private Definition current(UUID org,UUID project,UUID app,UUID caseId){
        return query("SELECT v.version,v.definition_hash,v.expected_results,v.dependencies FROM library_versions v JOIN library_cases c ON c.organization_id=v.organization_id AND c.project_id=v.project_id AND c.application_id=v.application_id AND c.id=v.case_id AND c.current_version=v.version WHERE v.organization_id=:org AND v.project_id=:project AND v.application_id=:app AND v.case_id=:case",org,project,app).param("case",caseId).query((row,index)->new Definition(row.getLong("version"),row.getString("definition_hash"),Arrays.stream((Object[])row.getArray("expected_results").getArray()).map(Object::toString).toList(),Arrays.stream((Object[])row.getArray("dependencies").getArray()).map(value->UUID.fromString(value.toString())).toList())).optional().orElseThrow(ResourceNotFoundException::new);
    }
    private void pin(UUID org,UUID project,UUID app,UUID caseId,Map<UUID,Dependency> pinned,Set<UUID> visiting){
        if(pinned.containsKey(caseId))return;
        if(!visiting.add(caseId))throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Cyclic prerequisite graph");
        if(pinned.size()+visiting.size()>500)throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Too many prerequisite definitions");
        Definition definition=current(org,project,app,caseId);
        for(UUID child:definition.dependencies())pin(org,project,app,child,pinned,visiting);
        visiting.remove(caseId);pinned.put(caseId,new Dependency(caseId,definition.version(),definition.hash()));
    }
    private String hash(UUID org,UUID project,UUID app,UUID caseId,long version,String definitionHash,List<PlanValidator.Step> steps,List<Dependency> dependencies){
        try{return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(json.writeValueAsString(new HashInput(PlanValidator.SCHEMA_VERSION,org,project,app,caseId,version,definitionHash,steps,dependencies)).getBytes(StandardCharsets.UTF_8)));}
        catch(java.security.NoSuchAlgorithmException impossible){throw new IllegalStateException(impossible);}
    }
    private boolean stale(UUID org,UUID project,UUID app,Plan plan){
        if(current(org,project,app,plan.caseId()).version()!=plan.definitionVersion())return true;
        return plan.dependencies().stream().anyMatch(dependency->current(org,project,app,dependency.caseId()).version()!=dependency.definitionVersion());
    }
    private final RowMapper<Plan> mapper=(row,index)->new Plan(row.getObject("id",UUID.class),row.getObject("case_id",UUID.class),row.getLong("definition_version"),row.getString("definition_hash"),row.getLong("version"),row.getObject("author_id",UUID.class),row.getInt("schema_version"),List.of(json.readValue(row.getString("steps"),PlanValidator.Step[].class)),List.of(json.readValue(row.getString("dependencies"),Dependency[].class)),row.getString("plan_hash"),row.getString("decision"),row.getObject("reviewer_id",UUID.class),row.getString("note"),row.getString("created_at"),false);
    private String select(){return "SELECT p.*,coalesce(r.decision,'AWAITING_REVIEW') AS decision,r.reviewer_id,r.note FROM preparation_plans p LEFT JOIN preparation_reviews r ON r.organization_id=p.organization_id AND r.project_id=p.project_id AND r.application_id=p.application_id AND r.plan_id=p.id WHERE p.organization_id=:org AND p.project_id=:project AND p.application_id=:app";}
    private Plan read(UUID org,UUID project,UUID app,UUID caseId,UUID id){return query(select()+" AND p.case_id=:case AND p.id=:id",org,project,app).param("case",caseId).param("id",id).query(mapper).optional().orElseThrow(ResourceNotFoundException::new);}
    private Plan freshness(UUID org,UUID project,UUID app,Plan p){return new Plan(p.id(),p.caseId(),p.definitionVersion(),p.definitionHash(),p.version(),p.authorId(),p.schemaVersion(),p.steps(),p.dependencies(),p.planHash(),p.decision(),p.reviewerId(),p.note(),p.createdAt(),stale(org,project,app,p));}
    public List<Plan> plans(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID caseId){return scope(identity,org,project,app,Permission.PROJECT_READ,actor->{current(org,project,app,caseId);return query(select()+" AND p.case_id=:case ORDER BY p.version DESC LIMIT 100",org,project,app).param("case",caseId).query(mapper).list().stream().map(p->freshness(org,project,app,p)).toList();});}
    public Plan propose(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID caseId,long definitionVersion,String definitionHash,List<PlanValidator.Step> input){
        return scope(identity,org,project,app,Permission.TEST_AUTHOR,actor->{
            lock(org,project,app);Definition definition=current(org,project,app,caseId);
            if(definition.version()!=definitionVersion||!definition.hash().equals(definitionHash))throw conflict();
            List<PlanValidator.Step> steps=PlanValidator.validate(input,definition.expected(),org);
            Map<UUID,Dependency> pins=new HashMap<>();for(UUID child:definition.dependencies())pin(org,project,app,child,pins,new HashSet<>());
            List<Dependency> dependencies=pins.values().stream().sorted(Comparator.comparing(Dependency::caseId)).toList();
            String hash=hash(org,project,app,caseId,definitionVersion,definitionHash,steps,dependencies);
            long version=query("SELECT coalesce(max(version),0)+1 FROM preparation_plans WHERE "+SCOPE+" AND case_id=:case",org,project,app).param("case",caseId).query(Long.class).single();UUID id=UUID.randomUUID();
            query("INSERT INTO preparation_plans(organization_id,project_id,application_id,id,case_id,definition_version,definition_hash,version,author_id,schema_version,steps,dependencies,plan_hash) VALUES(:org,:project,:app,:id,:case,:definitionVersion,:definitionHash,:version,:author,:schema,CAST(:steps AS jsonb),CAST(:dependencies AS jsonb),:hash)",org,project,app)
                .param("id",id).param("case",caseId).param("definitionVersion",definitionVersion).param("definitionHash",definitionHash).param("version",version).param("author",actor.userId()).param("schema",PlanValidator.SCHEMA_VERSION).param("steps",json.writeValueAsString(steps)).param("dependencies",json.writeValueAsString(dependencies)).param("hash",hash).update();return read(org,project,app,caseId,id);
        });
    }
    public Plan review(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID caseId,UUID id,String expectedHash,String decision,String note){
        if(!Set.of("APPROVED","CHANGES_REQUESTED").contains(Objects.toString(decision,""))||note==null||note.isBlank()||note.strip().length()>2000)throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Choose a review decision and add a note up to 2000 characters");
        return scope(identity,org,project,app,Permission.TEST_PUBLISH,actor->{
            lock(org,project,app);Plan plan=read(org,project,app,caseId,id);
            if(plan.authorId().equals(actor.userId()))throw new AccessDeniedException("A different reviewer must approve the prepared plan");
            if(!plan.decision().equals("AWAITING_REVIEW")||!plan.planHash().equals(expectedHash))throw conflict();
            if(decision.equals("APPROVED")){
                if(stale(org,project,app,plan))throw conflict();
                Definition definition=current(org,project,app,caseId);PlanValidator.validate(plan.steps(),definition.expected(),org);
                if(!hash(org,project,app,caseId,plan.definitionVersion(),plan.definitionHash(),plan.steps(),plan.dependencies()).equals(plan.planHash()))throw conflict();
            }
            query("INSERT INTO preparation_reviews(organization_id,project_id,application_id,id,plan_id,reviewer_id,plan_hash,decision,note) VALUES(:org,:project,:app,:id,:plan,:reviewer,:hash,:decision,:note)",org,project,app).param("id",UUID.randomUUID()).param("plan",id).param("reviewer",actor.userId()).param("hash",expectedHash).param("decision",decision).param("note",note.strip()).update();return freshness(org,project,app,read(org,project,app,caseId,id));
        });
    }
}
