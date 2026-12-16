package com.aegis.library;

import com.aegis.identity.AuthenticatedIdentity;
import com.aegis.tenancy.*;
import com.aegis.authorization.*;
import java.util.*;
import java.util.function.Function;
import java.security.MessageDigest;
import java.io.*;
import java.nio.charset.StandardCharsets;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Service;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.security.access.AccessDeniedException;

@Service
public class LibraryService {
    public record Definition(String featureName,String title,String objective,List<String> preconditions,List<String> expectedResults,List<UUID> dependencies,String priority,String sourceReference) {}
    public record Draft(UUID id,UUID authorId,long revision,boolean submitted,UUID targetCaseId,long baseVersion,UUID publishedCaseId,Long publishedVersion,Definition definition,String definitionHash,List<String> unresolvedDependencies) {}
    public record Published(UUID caseId,long version,UUID featureId,Definition definition,String definitionHash,UUID authorId,UUID reviewerId,String status,String stepReadiness,String createdAt) {}
    public record Review(UUID id,UUID draftId,long revision,String decision,String note,UUID authorId,UUID reviewerId,String definitionHash,UUID caseId,Long version,String createdAt) {}
    private final JdbcClient jdbc;private final TenantTransactions tenants;private final AuthorizationService authorization;
    public LibraryService(JdbcClient jdbc,TenantTransactions tenants,AuthorizationService authorization){this.jdbc=jdbc;this.tenants=tenants;this.authorization=authorization;}
    private static final String SCOPE="organization_id=:org AND project_id=:project AND application_id=:app";
    private JdbcClient.StatementSpec scoped(String sql,UUID org,UUID project,UUID app){return jdbc.sql(sql).param("org",org).param("project",project).param("app",app);}
    private <T> T scope(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,Permission permission,Function<TenantScope,T> work){
        return tenants.organization(identity,org,actor->{
            authorization.require(actor,project,permission);
            if(!scoped("SELECT EXISTS(SELECT 1 FROM applications WHERE organization_id=:org AND project_id=:project AND id=:app)",org,project,app).query(Boolean.class).single())throw new ResourceNotFoundException();
            return work.apply(actor);
        });
    }
    private ResponseStatusException bad(String message){return new ResponseStatusException(HttpStatus.BAD_REQUEST,message);}
    private ResponseStatusException conflict(){return new ResponseStatusException(HttpStatus.CONFLICT,"Definition or review state changed; reload before retrying");}
    private String text(String value,int max,String field){if(value==null||value.isBlank()||value.strip().length()>max)throw bad(field+" is required and must fit its length limit");return value.strip();}
    private List<String> lines(List<String> values,boolean required){
        if(values==null)values=List.of();if(values.size()>100||required&&values.isEmpty())throw bad("Supply 1 to 100 expected results");
        return values.stream().map(value->text(value,4000,"Definition line")).toList();
    }
    Definition normalize(Definition value){
        if(value==null)throw bad("Definition required");
        List<UUID> dependencies=value.dependencies()==null?List.of():value.dependencies();
        if(dependencies.size()>100||dependencies.stream().anyMatch(Objects::isNull))throw bad("Invalid dependencies");
        String priority=value.priority()==null?"medium":value.priority();if(!Set.of("low","medium","high","critical").contains(priority))throw bad("Unknown priority");
        String source=value.sourceReference();if(source!=null&&(source.getBytes(StandardCharsets.UTF_8).length>2000||source.isBlank()))throw bad("Invalid source reference");
        return new Definition(text(value.featureName(),120,"Feature"),text(value.title(),200,"Title"),text(value.objective(),4000,"Objective"),lines(value.preconditions(),false),lines(value.expectedResults(),true),dependencies.stream().distinct().sorted().toList(),priority,source);
    }
    private String hash(Definition definition){
        try{
            var bytes=new ByteArrayOutputStream();var output=new DataOutputStream(bytes);output.writeInt(1);
            for(String field:List.of(definition.featureName(),definition.title(),definition.objective(),definition.priority(),Objects.toString(definition.sourceReference(),"")))write(output,field);
            for(var list:List.of(definition.preconditions(),definition.expectedResults(),definition.dependencies().stream().map(UUID::toString).toList())){output.writeInt(list.size());for(String item:list)write(output,item);}
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes.toByteArray()));
        }catch(Exception impossible){throw new IllegalStateException(impossible);}
    }
    private void write(DataOutputStream output,String value)throws IOException{byte[] bytes=value.getBytes(StandardCharsets.UTF_8);output.writeInt(bytes.length);output.write(bytes);}
    private List<String> strings(java.sql.ResultSet row,String column)throws java.sql.SQLException{return Arrays.stream((Object[])row.getArray(column).getArray()).map(Object::toString).toList();}
    private Definition definition(java.sql.ResultSet row)throws java.sql.SQLException{return new Definition(row.getString("feature_name"),row.getString("title"),row.getString("objective"),strings(row,"preconditions"),strings(row,"expected_results"),strings(row,"dependencies").stream().map(UUID::fromString).toList(),row.getString("priority"),row.getString("source_reference"));}
    private final RowMapper<Draft> draftMapper=(row,index)->new Draft(row.getObject("id",UUID.class),row.getObject("author_id",UUID.class),row.getLong("revision"),row.getBoolean("submitted"),row.getObject("target_case_id",UUID.class),row.getLong("base_version"),row.getObject("published_case_id",UUID.class),row.getObject("published_version",Long.class),definition(row),row.getString("definition_hash"),strings(row,"unresolved_dependencies"));
    private final RowMapper<Published> versionMapper=(row,index)->new Published(row.getObject("case_id",UUID.class),row.getLong("version"),row.getObject("feature_id",UUID.class),definition(row),row.getString("definition_hash"),row.getObject("author_id",UUID.class),row.getObject("reviewer_id",UUID.class),"draft",row.getBoolean("prepared")?"prepared":"needs_preparation",row.getString("created_at"));
    private JdbcClient.StatementSpec fields(JdbcClient.StatementSpec query,Definition definition){return query.param("feature",definition.featureName()).param("title",definition.title()).param("objective",definition.objective()).param("preconditions",definition.preconditions().toArray(String[]::new),java.sql.Types.ARRAY).param("expected",definition.expectedResults().toArray(String[]::new),java.sql.Types.ARRAY).param("dependencies",definition.dependencies().toArray(UUID[]::new),java.sql.Types.ARRAY).param("priority",definition.priority()).param("source",definition.sourceReference(),java.sql.Types.VARCHAR).param("hash",hash(definition));}
    private Draft draft(UUID org,UUID project,UUID app,UUID id,boolean lock){return scoped("SELECT * FROM library_drafts WHERE "+SCOPE+" AND id=:id"+(lock?" FOR UPDATE":""),org,project,app).param("id",id).query(draftMapper).optional().orElseThrow(ResourceNotFoundException::new);}
    private long current(UUID org,UUID project,UUID app,UUID id,boolean lock){return scoped("SELECT current_version FROM library_cases WHERE "+SCOPE+" AND id=:id AND current_version>0"+(lock?" FOR UPDATE":""),org,project,app).param("id",id).query(Long.class).optional().orElseThrow(ResourceNotFoundException::new);}
    private List<Published> library(UUID org,UUID project,UUID app){return scoped("SELECT v.*,aegis_case_prepared(v.organization_id,v.project_id,v.application_id,v.case_id,v.version) AS prepared FROM library_versions v JOIN library_cases c ON c.organization_id=v.organization_id AND c.project_id=v.project_id AND c.application_id=v.application_id AND c.id=v.case_id AND c.current_version=v.version WHERE v.organization_id=:org AND v.project_id=:project AND v.application_id=:app ORDER BY v.feature_name,v.title,v.case_id",org,project,app).query(versionMapper).list();}
    public List<Published> library(AuthenticatedIdentity identity,UUID org,UUID project,UUID app){return scope(identity,org,project,app,Permission.PROJECT_READ,actor->library(org,project,app));}
    public List<Published> history(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID id){return scope(identity,org,project,app,Permission.PROJECT_READ,actor->{current(org,project,app,id,false);return scoped("SELECT *,aegis_case_prepared(organization_id,project_id,application_id,case_id,version) AS prepared FROM library_versions WHERE "+SCOPE+" AND case_id=:id ORDER BY version DESC",org,project,app).param("id",id).query(versionMapper).list();});}
    public List<Draft> drafts(AuthenticatedIdentity identity,UUID org,UUID project,UUID app){return scope(identity,org,project,app,Permission.PROJECT_READ,actor->scoped("SELECT * FROM library_drafts WHERE "+SCOPE+" ORDER BY updated_at DESC,id",org,project,app).query(draftMapper).list());}
    public Map<String,Boolean> capabilities(AuthenticatedIdentity identity,UUID org,UUID project,UUID app){return scope(identity,org,project,app,Permission.PROJECT_READ,actor->{var roles=jdbc.sql("SELECT role FROM project_role_bindings WHERE organization_id=:org AND project_id=:project AND (user_id=:user OR team_id IN(SELECT team_id FROM team_memberships WHERE organization_id=:org AND user_id=:user))").param("org",org).param("project",project).param("user",actor.userId()).query(String.class).list().stream().map(ProjectRole::valueOf).toList();return Map.of("canAuthor",roles.stream().anyMatch(role->role.permits(Permission.TEST_AUTHOR)),"canReview",roles.stream().anyMatch(role->role.permits(Permission.TEST_PUBLISH)));});}
    private void dependencies(UUID org,UUID project,UUID app,Definition definition,UUID candidate){
        var graph=new HashMap<UUID,List<UUID>>();for(var published:library(org,project,app))graph.put(published.caseId(),published.definition().dependencies());
        for(UUID dependency:definition.dependencies())if(dependency.equals(candidate)||!graph.containsKey(dependency))throw bad("Dependency must be a different published test in this application");
        if(candidate!=null){graph.put(candidate,definition.dependencies());visit(candidate,graph,new HashSet<>(),new HashSet<>());}
    }
    private void visit(UUID id,Map<UUID,List<UUID>> graph,Set<UUID> path,Set<UUID> done){if(done.contains(id))return;if(!path.add(id))throw bad("Circular dependencies are not allowed");for(UUID child:graph.getOrDefault(id,List.of()))visit(child,graph,path,done);path.remove(id);done.add(id);}
    public Draft create(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,Definition input,UUID target,Long base,List<String> unresolved){
        Definition definition=normalize(input);List<String> pending=lines(unresolved,false).stream().distinct().toList();
        return scope(identity,org,project,app,Permission.TEST_AUTHOR,actor->createScoped(actor,org,project,app,definition,target,base,pending));
    }
    // Called only within an authorized tenant transaction, including atomic chat-to-draft saves.
    Draft createScoped(TenantScope actor,UUID org,UUID project,UUID app,Definition definition,UUID target,Long base,List<String> pending){

            long version=target==null?0:current(org,project,app,target,false);if(target!=null&&(base==null||version!=base))throw conflict();
            dependencies(org,project,app,definition,target);
            if(target==null && definition.sourceReference()!=null){
                var existing=scoped("SELECT * FROM library_drafts WHERE "+SCOPE+" AND author_id=:author AND source_reference=:source AND target_case_id IS NULL",org,project,app).param("author",actor.userId()).param("source",definition.sourceReference()).query(draftMapper).optional();
                if(existing.isPresent()){if(!existing.get().definitionHash().equals(hash(definition))||!existing.get().unresolvedDependencies().equals(pending))throw conflict();return existing.get();}
            }
            return fields(scoped("INSERT INTO library_drafts(organization_id,project_id,application_id,id,author_id,target_case_id,base_version,feature_name,title,objective,preconditions,expected_results,dependencies,priority,source_reference,definition_hash,unresolved_dependencies) VALUES(:org,:project,:app,:id,:author,:target,:base,:feature,:title,:objective,:preconditions,:expected,:dependencies,:priority,:source,:hash,:pending) RETURNING *",org,project,app),definition)
                .param("id",UUID.randomUUID()).param("author",actor.userId()).param("target",target,java.sql.Types.OTHER).param("base",version).param("pending",pending.toArray(String[]::new),java.sql.Types.ARRAY).query(draftMapper).single();
    }
    private void editable(Draft draft,TenantScope actor,long revision){if(!draft.authorId().equals(actor.userId()))throw new AccessDeniedException("Only the author can edit this draft");if(draft.revision()!=revision||draft.publishedVersion()!=null)throw conflict();}
    private Draft update(UUID org,UUID project,UUID app,Draft draft,Definition definition,List<String> pending){return fields(scoped("UPDATE library_drafts SET feature_name=:feature,title=:title,objective=:objective,preconditions=:preconditions,expected_results=:expected,dependencies=:dependencies,priority=:priority,definition_hash=:hash,source_reference=:source,unresolved_dependencies=:pending,submitted=false,revision=revision+1,updated_at=now() WHERE "+SCOPE+" AND id=:id RETURNING *",org,project,app),definition).param("pending",pending.toArray(String[]::new),java.sql.Types.ARRAY).param("id",draft.id()).query(draftMapper).single();}
    public Draft edit(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID id,long revision,Definition input){Definition definition=normalize(input);return scope(identity,org,project,app,Permission.TEST_AUTHOR,actor->{Draft draft=draft(org,project,app,id,true);editable(draft,actor,revision);if(!Objects.equals(definition.sourceReference(),draft.definition().sourceReference()))throw bad("Source provenance cannot be changed");dependencies(org,project,app,definition,draft.targetCaseId());return update(org,project,app,draft,definition,draft.unresolvedDependencies());});}
    public Draft resolve(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID id,long revision,Map<String,UUID> mapping){return scope(identity,org,project,app,Permission.TEST_AUTHOR,actor->{Draft draft=draft(org,project,app,id,true);editable(draft,actor,revision);if(mapping==null||!mapping.keySet().equals(new HashSet<>(draft.unresolvedDependencies()))||mapping.values().stream().anyMatch(Objects::isNull))throw bad("Map every source dependency to a published test");Definition old=draft.definition();var resolved=new ArrayList<>(old.dependencies());resolved.addAll(mapping.values());Definition definition=normalize(new Definition(old.featureName(),old.title(),old.objective(),old.preconditions(),old.expectedResults(),resolved,old.priority(),old.sourceReference()));dependencies(org,project,app,definition,draft.targetCaseId());return update(org,project,app,draft,definition,List.of());});}
    public Draft submit(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID id,long revision){return scope(identity,org,project,app,Permission.TEST_AUTHOR,actor->{Draft draft=draft(org,project,app,id,true);editable(draft,actor,revision);if(draft.submitted())throw conflict();if(!draft.unresolvedDependencies().isEmpty())throw bad("Resolve imported dependencies before submitting");return scoped("UPDATE library_drafts SET submitted=true,revision=revision+1,updated_at=now() WHERE "+SCOPE+" AND id=:id RETURNING *",org,project,app).param("id",id).query(draftMapper).single();});}
    public Review review(AuthenticatedIdentity identity,UUID org,UUID project,UUID app,UUID id,long revision,String expectedHash,String decision,String inputNote){
        if(!Set.of("PUBLISHED","CHANGES_REQUESTED").contains(Objects.toString(decision,"")))throw bad("Unknown review decision");String note=text(inputNote,2000,"Review note");
        return scope(identity,org,project,app,Permission.TEST_PUBLISH,actor->{
            scoped("SELECT pg_advisory_xact_lock(hashtextextended(:org::text||:project::text||:app::text,0))",org,project,app).query(Object.class).single();
            Draft draft=draft(org,project,app,id,true);
            if(draft.authorId().equals(actor.userId()))throw new AccessDeniedException("A different reviewer must approve the definition");
            if(!draft.submitted()||draft.revision()!=revision||draft.publishedVersion()!=null||!draft.definitionHash().equals(expectedHash))throw conflict();
            if(!draft.unresolvedDependencies().isEmpty())throw bad("Imported dependencies are unresolved");
            UUID caseId=null;Long version=null;
            if(decision.equals("PUBLISHED")){
                caseId=draft.targetCaseId()==null?UUID.randomUUID():draft.targetCaseId();
                dependencies(org,project,app,draft.definition(),caseId);
                if(draft.targetCaseId()==null){scoped("INSERT INTO library_cases(organization_id,project_id,application_id,id,created_by) VALUES(:org,:project,:app,:id,:actor)",org,project,app).param("id",caseId).param("actor",actor.userId()).update();version=1L;}
                else {long current=current(org,project,app,caseId,true);if(current!=draft.baseVersion())throw conflict();version=current+1;}
                UUID feature=UUID.randomUUID();scoped("INSERT INTO library_features(organization_id,project_id,application_id,id,name) VALUES(:org,:project,:app,:id,:name) ON CONFLICT DO NOTHING",org,project,app).param("id",feature).param("name",draft.definition().featureName()).update();
                feature=scoped("SELECT id FROM library_features WHERE "+SCOPE+" AND lower(name)=lower(:name)",org,project,app).param("name",draft.definition().featureName()).query(UUID.class).single();
                fields(scoped("INSERT INTO library_versions(organization_id,project_id,application_id,case_id,version,id,feature_id,feature_name,title,objective,preconditions,expected_results,dependencies,priority,source_reference,definition_hash,author_id,reviewer_id) VALUES(:org,:project,:app,:case,:version,:id,:featureId,:feature,:title,:objective,:preconditions,:expected,:dependencies,:priority,:source,:hash,:author,:reviewer)",org,project,app),draft.definition())
                    .param("case",caseId).param("version",version).param("id",UUID.randomUUID()).param("featureId",feature).param("author",draft.authorId()).param("reviewer",actor.userId()).update();
                scoped("UPDATE library_cases SET current_version=:version WHERE "+SCOPE+" AND id=:id",org,project,app).param("version",version).param("id",caseId).update();
            }
            UUID reviewId=UUID.randomUUID();
            Review review=scoped("INSERT INTO library_reviews(organization_id,project_id,application_id,id,draft_id,revision,author_id,reviewer_id,decision,definition_hash,note,case_id,version) VALUES(:org,:project,:app,:id,:draft,:revision,:author,:reviewer,:decision,:hash,:note,:case,:version) RETURNING id,draft_id,revision,decision,note,author_id,reviewer_id,definition_hash,case_id,version,created_at::text",org,project,app)
                .param("id",reviewId).param("draft",id).param("revision",revision).param("author",draft.authorId()).param("reviewer",actor.userId()).param("decision",decision).param("hash",draft.definitionHash()).param("note",note).param("case",caseId,java.sql.Types.OTHER).param("version",version,java.sql.Types.BIGINT).query(Review.class).single();
            scoped("SELECT aegis_close_library_review(:org,:project,:app,:id,:revision,:case,:version)",org,project,app).param("case",caseId,java.sql.Types.OTHER).param("version",version,java.sql.Types.BIGINT).param("id",id).param("revision",revision).query(Object.class).single();
            return review;
        });
    }
    public List<Review> reviews(AuthenticatedIdentity identity,UUID org,UUID project,UUID app){return scope(identity,org,project,app,Permission.PROJECT_READ,actor->scoped("SELECT id,draft_id,revision,decision,note,author_id,reviewer_id,definition_hash,case_id,version,created_at::text FROM library_reviews WHERE "+SCOPE+" ORDER BY created_at DESC,id",org,project,app).query(Review.class).list());}
}
