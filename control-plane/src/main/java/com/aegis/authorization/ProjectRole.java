package com.aegis.authorization;

import java.util.Set;

public enum ProjectRole {
    VIEWER(Set.of(Permission.PROJECT_READ)),
    AUTHOR(Set.of(Permission.PROJECT_READ, Permission.TEST_AUTHOR)),
    EXECUTOR(Set.of(Permission.PROJECT_READ, Permission.RUN_REQUEST)),
    REVIEWER(Set.of(Permission.PROJECT_READ, Permission.TEST_AUTHOR, Permission.TEST_PUBLISH, Permission.REPAIR_APPROVE)),
    ADMINISTRATOR(Set.of(Permission.PROJECT_READ, Permission.PROJECT_ADMINISTER));

    private final Set<Permission> permissions;
    ProjectRole(Set<Permission> permissions) { this.permissions = permissions; }
    public boolean permits(Permission permission) { return permissions.contains(permission); }
}
