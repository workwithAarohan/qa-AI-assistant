package com.aegis.tenancy;

import java.util.UUID;

public record TenantScope(UUID userId, UUID organizationId) {}
