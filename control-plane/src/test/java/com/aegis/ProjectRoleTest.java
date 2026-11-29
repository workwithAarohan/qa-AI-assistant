package com.aegis;

import com.aegis.authorization.*;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.assertThat;

class ProjectRoleTest {
    @Test void administrationDoesNotAuthorizeExecutionOrReview() {
        assertThat(ProjectRole.ADMINISTRATOR.permits(Permission.PROJECT_ADMINISTER)).isTrue();
        assertThat(ProjectRole.ADMINISTRATOR.permits(Permission.REPAIR_APPROVE)).isFalse();
        assertThat(ProjectRole.ADMINISTRATOR.permits(Permission.RUN_REQUEST)).isFalse();
    }
    @Test void authorExecutorAndReviewerHaveSeparateAuthority() {
        assertThat(ProjectRole.AUTHOR.permits(Permission.REPAIR_APPROVE)).isFalse();
        assertThat(ProjectRole.AUTHOR.permits(Permission.RUN_REQUEST)).isFalse();
        assertThat(ProjectRole.EXECUTOR.permits(Permission.TEST_AUTHOR)).isFalse();
        assertThat(ProjectRole.REVIEWER.permits(Permission.RUN_REQUEST)).isFalse();
    }
}
