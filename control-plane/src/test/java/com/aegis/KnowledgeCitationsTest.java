package com.aegis;
import com.aegis.library.KnowledgeCitations;
import java.util.Set;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.assertThat;
class KnowledgeCitationsTest {
 @Test void preservesOnlyRetrievedIdentifiers(){
   assertThat(KnowledgeCitations.validate("Supported [knowledge:one:v1] invented [knowledge:two:v2]",Set.of("knowledge:one:v1")))
     .isEqualTo("Supported [knowledge:one:v1] invented [source unavailable]");
 }
 @Test void emptyContextCannotProduceValidCitation(){
   assertThat(KnowledgeCitations.validate("Claim [knowledge:one:v1]",Set.of())).isEqualTo("Claim [source unavailable]");
 }
}
