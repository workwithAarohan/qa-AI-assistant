package com.aegis.library;

import com.aegis.authorization.*;
import com.aegis.identity.AuthenticatedIdentity;
import com.aegis.tenancy.*;
import java.util.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.http.HttpStatus;

@Service
public class KnowledgeService {
  public record Document(UUID id, String title, String documentType, String state,
      UUID ownerId, long currentVersion, String updatedAt) {}
  public record CreateInput(String title, String documentType, String content, String sourceReference) {}
  public record Version(UUID id, long version, String contentHash, String sourceReference, UUID authorId, UUID reviewerId, String createdAt, String approvedAt, String content) {}
  public record Retrieval(UUID documentId, long version, String title, String excerpt, String citation) {}
  public record RetrieveInput(String query) {}
  private final JdbcClient jdbc; private final TenantTransactions tenants; private final AuthorizationService authorization;
  public KnowledgeService(JdbcClient jdbc, TenantTransactions tenants, AuthorizationService authorization) {
    this.jdbc=jdbc; this.tenants=tenants; this.authorization=authorization;
  }
  public List<Document> list(AuthenticatedIdentity identity, UUID org, UUID project, UUID app) {
    return tenants.organization(identity, org, actor -> {
      authorization.require(actor, project, Permission.PROJECT_READ);
      return listScoped(org,project,app);
    });
  }
  private List<Document> listScoped(UUID org,UUID project,UUID app) {
      return jdbc.sql("SELECT id,title,document_type,state,owner_id,current_version,updated_at::text AS updatedAt FROM knowledge_documents WHERE organization_id=:org AND project_id=:project AND application_id=:app ORDER BY updated_at DESC,id")
        .param("org",org).param("project",project).param("app",app)
        .query((row,n)->new Document(row.getObject("id",UUID.class),row.getString("title"),row.getString("document_type"),row.getString("state"),row.getObject("owner_id",UUID.class),row.getLong("current_version"),row.getString("updatedAt"))).list();
  }
  public Document create(AuthenticatedIdentity identity, UUID org, UUID project, UUID app, CreateInput input) {
    if (input == null || input.title()==null || input.title().isBlank() || input.content()==null || input.content().isBlank())
      throw new org.springframework.web.server.ResponseStatusException(HttpStatus.BAD_REQUEST,"Title and content are required");
    if(input.title().strip().length()>200 || input.content().length()>200000 || (input.sourceReference()!=null && input.sourceReference().length()>2000))
      throw new org.springframework.web.server.ResponseStatusException(HttpStatus.BAD_REQUEST,"Document exceeds its length limit");
    if (input.documentType()==null || !Set.of("REQUIREMENT","GUIDE","RUNBOOK","NOTE").contains(input.documentType()))
      throw new IllegalArgumentException("Unknown document type");
    return tenants.organization(identity, org, actor -> {
      authorization.require(actor, project, Permission.TEST_AUTHOR);
      UUID id=UUID.randomUUID(); UUID versionId=UUID.randomUUID();
      String hash;
      try { hash=HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(input.content().getBytes(StandardCharsets.UTF_8))); }
      catch(Exception e){ throw new IllegalStateException(e); }
      jdbc.sql("INSERT INTO knowledge_documents(organization_id,project_id,application_id,id,title,document_type,owner_id,current_version) VALUES(:org,:project,:app,:id,:title,:type,:owner,1)")
        .param("org",org).param("project",project).param("app",app).param("id",id).param("title",input.title().strip()).param("type",input.documentType()).param("owner",actor.userId()).update();
      jdbc.sql("INSERT INTO knowledge_versions(organization_id,project_id,application_id,document_id,version,id,content,content_hash,source_reference,author_id) VALUES(:org,:project,:app,:doc,1,:id,:content,:hash,:source,:author)")
        .param("org",org).param("project",project).param("app",app).param("doc",id).param("id",versionId).param("content",input.content()).param("hash",hash).param("source",input.sourceReference()).param("author",actor.userId()).update();
      return new Document(id,input.title().strip(),input.documentType(),"DRAFT",actor.userId(),1,"");
    });
  }
  public List<Version> versions(AuthenticatedIdentity identity, UUID org, UUID project, UUID app, UUID id) {
return tenants.organization(identity, org, actor -> { authorization.require(actor, project, Permission.PROJECT_READ); return jdbc.sql("SELECT content,id,version,content_hash,source_reference,author_id,reviewer_id,created_at::text AS createdAt,approved_at::text AS approvedAt FROM knowledge_versions WHERE organization_id=:org AND project_id=:project AND application_id=:app AND document_id=:id ORDER BY version DESC").param("org",org).param("project",project).param("app",app).param("id",id).query((r,n)->new Version(r.getObject("id",UUID.class),r.getLong("version"),r.getString("content_hash"),r.getString("source_reference"),r.getObject("author_id",UUID.class),r.getObject("reviewer_id",UUID.class),r.getString("createdAt"),r.getString("approvedAt"),r.getString("content"))).list(); });
  }
  public List<Retrieval> retrieve(AuthenticatedIdentity identity, UUID org, UUID project, UUID app, RetrieveInput input) {
    return tenants.organization(identity, org, actor -> {
      authorization.require(actor, project, Permission.PROJECT_READ);
      String query = input == null || input.query()==null ? "" : input.query().strip();
      if (query.isBlank()) return List.of();
      query=Arrays.stream(query.toLowerCase(Locale.ROOT).split("[^\\p{L}\\p{N}]+"))
        .filter(term->term.length()>2 && !Set.of("the","and","for","with","this","that","from","into","your","have","what","does","use").contains(term))
        .distinct().limit(24).collect(java.util.stream.Collectors.joining(" OR "));
      if(query.isBlank())return List.of();
      return jdbc.sql("SELECT d.id,d.title,v.version,v.content,v.source_reference FROM knowledge_documents d JOIN knowledge_versions v ON v.organization_id=d.organization_id AND v.project_id=d.project_id AND v.application_id=d.application_id AND v.document_id=d.id AND v.version=d.current_version WHERE d.organization_id=:org AND d.project_id=:project AND d.application_id=:app AND d.state='APPROVED' AND v.approved_at IS NOT NULL AND to_tsvector('english',d.title || ' ' || v.content) @@ websearch_to_tsquery('english',:query) ORDER BY d.updated_at DESC LIMIT 8")
        .param("org",org).param("project",project).param("app",app).param("query",query).query((r,n)->{String content=r.getString("content"); String excerpt=content.length()>500?content.substring(0,500)+"…":content; return new Retrieval(r.getObject("id",UUID.class),r.getLong("version"),r.getString("title"),excerpt,"knowledge:"+r.getObject("id",UUID.class)+":v"+r.getLong("version"));}).list();
    });
  }
  public Document transition(AuthenticatedIdentity identity, UUID org, UUID project, UUID app, UUID id, String action) {
    if(!Set.of("submit","approve","archive","reject").contains(action))throw new org.springframework.web.server.ResponseStatusException(HttpStatus.BAD_REQUEST,"Unknown action");
    return tenants.organization(identity, org, actor -> {
      var permission = !"submit".equals(action) ? Permission.TEST_PUBLISH : Permission.TEST_AUTHOR;
      authorization.require(actor, project, permission);
      var row = jdbc.sql("SELECT owner_id,current_version,state FROM knowledge_documents WHERE organization_id=:org AND project_id=:project AND application_id=:app AND id=:id FOR UPDATE")
        .param("org",org).param("project",project).param("app",app).param("id",id).query((r,n)->new Object[]{r.getObject("owner_id",UUID.class),r.getLong("current_version"),r.getString("state")}).optional().orElseThrow();
      String state=(String)row[2];
      if("reject".equals(action)) {
        if(actor.userId().equals(row[0]) || !state.equals("IN_REVIEW"))throw new org.springframework.web.server.ResponseStatusException(HttpStatus.CONFLICT,"Independent review of a submitted version required");
        jdbc.sql("UPDATE knowledge_documents SET state='DRAFT',updated_at=now() WHERE organization_id=:org AND project_id=:project AND application_id=:app AND id=:id").param("org",org).param("project",project).param("app",app).param("id",id).update();
        return listScoped(org,project,app).stream().filter(d->d.id().equals(id)).findFirst().orElseThrow();
      }
      if ("submit".equals(action)) { if (!actor.userId().equals(row[0]) || !state.equals("DRAFT")) throw new IllegalStateException("Only the owner can submit a draft"); jdbc.sql("UPDATE knowledge_documents SET state='IN_REVIEW',updated_at=now() WHERE organization_id=:org AND project_id=:project AND application_id=:app AND id=:id").param("org",org).param("project",project).param("app",app).param("id",id).update(); }
      else if ("archive".equals(action)) { if (!state.equals("APPROVED")) throw new IllegalStateException("Only approved documents can be archived"); jdbc.sql("UPDATE knowledge_documents SET state='ARCHIVED',updated_at=now() WHERE organization_id=:org AND project_id=:project AND application_id=:app AND id=:id").param("org",org).param("project",project).param("app",app).param("id",id).update(); }
      else { if (actor.userId().equals(row[0]) || !state.equals("IN_REVIEW")) throw new IllegalStateException("An independent reviewer must approve an in-review document"); jdbc.sql("UPDATE knowledge_documents SET state='APPROVED',updated_at=now() WHERE organization_id=:org AND project_id=:project AND application_id=:app AND id=:id").param("org",org).param("project",project).param("app",app).param("id",id).update(); jdbc.sql("UPDATE knowledge_versions SET reviewer_id=:reviewer,approved_at=now() WHERE organization_id=:org AND project_id=:project AND application_id=:app AND document_id=:id AND version=:version").param("org",org).param("project",project).param("app",app).param("id",id).param("version",row[1]).param("reviewer",actor.userId()).update(); }
      return listScoped(org,project,app).stream().filter(d->d.id().equals(id)).findFirst().orElseThrow();
    });
  }
  public Document revise(AuthenticatedIdentity identity, UUID org, UUID project, UUID app, UUID id, long expectedVersion, String content, String source) {
    if(content==null || content.isBlank() || content.length()>200000 || (source!=null && source.length()>2000))
      throw new org.springframework.web.server.ResponseStatusException(HttpStatus.BAD_REQUEST,"Invalid document content or source");
    return tenants.organization(identity,org,actor->{
      authorization.require(actor,project,Permission.TEST_AUTHOR);
      var document=jdbc.sql("SELECT owner_id,current_version,state FROM knowledge_documents WHERE organization_id=:org AND project_id=:project AND application_id=:app AND id=:id FOR UPDATE")
        .param("org",org).param("project",project).param("app",app).param("id",id).query((r,n)->new Object[]{r.getObject("owner_id",UUID.class),r.getLong("current_version"),r.getString("state")}).optional().orElseThrow(ResourceNotFoundException::new);
      if(!actor.userId().equals(document[0]))throw new org.springframework.security.access.AccessDeniedException("Only the owner can revise knowledge");
      if((long)document[1]!=expectedVersion || !Set.of("DRAFT","APPROVED").contains(document[2]))throw new org.springframework.web.server.ResponseStatusException(HttpStatus.CONFLICT,"Reload the current document before revising");
      String hash;
      try{hash=HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(content.getBytes(StandardCharsets.UTF_8)));}catch(Exception e){throw new IllegalStateException(e);}
      jdbc.sql("INSERT INTO knowledge_versions(organization_id,project_id,application_id,document_id,version,id,content,content_hash,source_reference,author_id) VALUES(:org,:project,:app,:id,:version,:versionId,:content,:hash,:source,:author)")
        .param("org",org).param("project",project).param("app",app).param("id",id).param("version",expectedVersion+1).param("versionId",UUID.randomUUID()).param("content",content).param("hash",hash).param("source",source,java.sql.Types.VARCHAR).param("author",actor.userId()).update();
      jdbc.sql("UPDATE knowledge_documents SET state='DRAFT',current_version=current_version+1,updated_at=now() WHERE organization_id=:org AND project_id=:project AND application_id=:app AND id=:id")
        .param("org",org).param("project",project).param("app",app).param("id",id).update();
      return listScoped(org,project,app).stream().filter(d->d.id().equals(id)).findFirst().orElseThrow();
    });
  }
}
