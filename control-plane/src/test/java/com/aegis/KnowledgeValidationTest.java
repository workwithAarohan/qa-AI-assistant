package com.aegis;

import com.aegis.library.KnowledgeService;
import org.junit.jupiter.api.Test;
import org.springframework.web.server.ResponseStatusException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class KnowledgeValidationTest {
  private final KnowledgeService service=new KnowledgeService(null,null,null);
  @Test void rejectsBlankContentBeforePersistence() {
    assertThatThrownBy(()->service.create(null,null,null,null,new KnowledgeService.CreateInput("Title","GUIDE"," ",null)))
      .isInstanceOf(ResponseStatusException.class);
  }
  @Test void rejectsOversizedContentBeforePersistence() {
    assertThatThrownBy(()->service.create(null,null,null,null,new KnowledgeService.CreateInput("Title","GUIDE","x".repeat(200001),null)))
      .isInstanceOf(ResponseStatusException.class);
  }
}
