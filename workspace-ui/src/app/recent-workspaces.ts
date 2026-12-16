import { Injectable, inject, signal } from "@angular/core";
import { HttpClient, HttpErrorResponse } from "@angular/common/http";
import { firstValueFrom } from "rxjs";
import { NamedResource } from "./catalog-api";
export interface RecentWorkspace {
  organizationId: string;
  projectId: string;
  applicationId: string;
  organizationName: string;
  projectName: string;
  applicationName: string;
  openedAt: number;
}
@Injectable({ providedIn: "root" })
export class RecentWorkspaces {
  private readonly http = inject(HttpClient);
  readonly items = signal<RecentWorkspace[]>([]);
  private user = "";
  private generation = 0;
  private key() {
    return "aegis.recent-workspaces.v1:" + this.user;
  }
  private read(): RecentWorkspace[] {
    try {
      const value = JSON.parse(localStorage.getItem(this.key()) || "[]");
      return Array.isArray(value)
        ? value
            .filter(
              (x) =>
                x &&
                [
                  "organizationId",
                  "projectId",
                  "applicationId",
                  "organizationName",
                  "projectName",
                  "applicationName",
                ].every((k) => typeof x[k] === "string") &&
                Number.isFinite(x.openedAt),
            )
            .slice(0, 6)
        : [];
    } catch {
      return [];
    }
  }
  private write(items: RecentWorkspace[]) {
    try {
      localStorage.setItem(this.key(), JSON.stringify(items));
    } catch {}
  }
  clear() {
    this.generation++;
    this.user = "";
    this.items.set([]);
  }
  async refresh(user: string, organizations: NamedResource[]) {
    const generation = ++this.generation;
    this.user = user;
    this.items.set([]);
    const stored = this.read();
    const results = await Promise.all(
      stored.map(async (item) => {
        const org = organizations.find((x) => x.id === item.organizationId);
        if (!org) return { item, remove: true };
        const base =
          "/api/organizations/" + encodeURIComponent(org.id) + "/projects";
        try {
          const projects = await firstValueFrom(
            this.http.get<NamedResource[]>(base),
          );
          const project = projects.find((x) => x.id === item.projectId);
          if (!project) return { item, remove: true };
          const apps = await firstValueFrom(
            this.http.get<NamedResource[]>(
              base + "/" + encodeURIComponent(project.id) + "/applications",
            ),
          );
          const app = apps.find((x) => x.id === item.applicationId);
          if (!app) return { item, remove: true };
          return {
            item: {
              ...item,
              organizationName: org.name,
              projectName: project.name,
              applicationName: app.name,
            },
            valid: true,
          };
        } catch (error) {
          return {
            item,
            remove:
              error instanceof HttpErrorResponse &&
              [401, 403, 404].includes(error.status),
          };
        }
      }),
    );
    if (generation !== this.generation || user !== this.user) return;
    this.write(results.filter((x) => !x.remove).map((x) => x.item));
    this.items.set(results.filter((x) => x.valid).map((x) => x.item));
  }
  record(user: string, item: RecentWorkspace) {
    if (this.user !== user) {
      this.user = user;
      this.items.set([]);
    }
    this.generation++;
    const matches = (x: RecentWorkspace) =>
      x.organizationId === item.organizationId &&
      x.projectId === item.projectId &&
      x.applicationId === item.applicationId;
    this.write([item, ...this.read().filter((x) => !matches(x))].slice(0, 6));
    this.items.update((items) =>
      [item, ...items.filter((x) => !matches(x))].slice(0, 6),
    );
  }
  remove(item: RecentWorkspace) {
    this.generation++;
    const keep = (x: RecentWorkspace) =>
      !(
        x.organizationId === item.organizationId &&
        x.projectId === item.projectId &&
        x.applicationId === item.applicationId
      );
    this.write(this.read().filter(keep));
    this.items.update((items) => items.filter(keep));
  }
  link(item: RecentWorkspace) {
    return [
      "/workspace",
      item.organizationId,
      item.projectId,
      item.applicationId,
      "overview",
    ];
  }
  when(time: number) {
    const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
    return minutes < 1
      ? "Just now"
      : minutes < 60
        ? minutes + "m ago"
        : minutes < 1440
          ? Math.floor(minutes / 60) + "h ago"
          : Math.floor(minutes / 1440) + "d ago";
  }
}
