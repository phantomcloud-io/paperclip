import { describe, expect, it } from "vitest";
import {
  isOrganizationChangeRecommendation,
  parseRoomRecommendation,
  readRoomRecommendation,
  splitStreamingFacilitatorContent,
} from "./conference-room-recommendations.js";

describe("conference-room-recommendations", () => {
  it("parses and strips a recommendation block", () => {
    const raw = [
      "I recommend verifying the integration.",
      "",
      "%%RECOMMENDATION%%",
      '{"title":"Verify GitHub integration","description":"Check status API","assigneeAgentName":"Repository Engineer"}',
      "%%/RECOMMENDATION%%",
    ].join("\n");

    const { cleanedBody, recommendation } = parseRoomRecommendation(raw);
    expect(cleanedBody).toBe("I recommend verifying the integration.");
    expect(recommendation).toEqual({
      title: "Verify GitHub integration",
      description: "Check status API",
      assigneeAgentName: "Repository Engineer",
    });
  });

  it("reads recommendation status from message metadata", () => {
    const rec = readRoomRecommendation({
      recommendation: {
        title: "Verify GitHub",
        status: "accepted",
        issueIdentifier: "PHA-1015",
      },
    });
    expect(rec?.status).toBe("accepted");
    expect(rec?.issueIdentifier).toBe("PHA-1015");
  });

  it("hides an incomplete recommendation block while streaming", () => {
    const partial = [
      "Here is my recommendation.",
      "",
      "%%RECOMMENDATION%%",
      '{"title":"Verify C7","description":"Still typing',
    ].join("\n");

    expect(splitStreamingFacilitatorContent(partial)).toEqual({
      displayBody: "Here is my recommendation.",
      streamingRecommendation: null,
      recommendationLoading: true,
    });
  });

  it("hides an incomplete responsibility block while streaming", () => {
    const partial = [
      "I'll track that down.",
      "",
      "%%RESPONSIBILITY%%",
      '{"kind":"knowledge_retrieval","owner":"proxy"',
    ].join("\n");

    expect(splitStreamingFacilitatorContent(partial)).toEqual({
      displayBody: "I'll track that down.",
      streamingRecommendation: null,
      recommendationLoading: false,
    });
  });

  it("strips a complete responsibility block while streaming", () => {
    const complete = [
      "Checking our records.",
      "",
      "%%RESPONSIBILITY%%",
      '{"kind":"knowledge_retrieval","owner":"proxy","needsApproval":false,"backgroundAllowed":true}',
      "%%/RESPONSIBILITY%%",
    ].join("\n");

    expect(splitStreamingFacilitatorContent(complete)).toEqual({
      displayBody: "Checking our records.",
      streamingRecommendation: null,
      recommendationLoading: false,
    });
  });

  it("parses existingIssueIdentifier for wake-existing recommendations", () => {
    const raw = [
      "%%RECOMMENDATION%%",
      '{"title":"Run PHA-1046","assigneeAgentName":"Platform Reliability Engineer","existingIssueIdentifier":"PHA-1046"}',
      "%%/RECOMMENDATION%%",
    ].join("\n");
    const { recommendation } = parseRoomRecommendation(raw);
    expect(recommendation).toMatchObject({
      title: "Run PHA-1046",
      existingIssueIdentifier: "PHA-1046",
    });
  });

  it("parses project and parent fields on recommendations", () => {
    const raw = [
      "%%RECOMMENDATION%%",
      '{"title":"Mobile v1","assigneeAgentName":"Repository Engineer","projectName":"Conference Room Mobile","repoUrl":"https://github.com/PhantomOrganization/paperclip.git","parentIssueIdentifier":"PHA-1015"}',
      "%%/RECOMMENDATION%%",
    ].join("\n");
    const { recommendation } = parseRoomRecommendation(raw);
    expect(recommendation).toMatchObject({
      title: "Mobile v1",
      projectName: "Conference Room Mobile",
      parentIssueIdentifier: "PHA-1015",
    });
  });

  it("parses staff_team recommendations with members", () => {
    const raw = [
      "Let's bring on a small pod.",
      "",
      "%%RECOMMENDATION%%",
      JSON.stringify({
        kind: "staff_team",
        title: "Launch eng pod",
        description: "Ship the mobile slice",
        members: [
          { name: "Repository Engineer", role: "engineer", capabilities: "Owns PRs" },
          { name: "Product Partner", role: "pm", title: "Product Partner" },
        ],
      }),
      "%%/RECOMMENDATION%%",
    ].join("\n");
    const { cleanedBody, recommendation } = parseRoomRecommendation(raw);
    expect(cleanedBody).toBe("Let's bring on a small pod.");
    expect(recommendation).toMatchObject({
      kind: "staff_team",
      title: "Launch eng pod",
      members: [
        { name: "Repository Engineer", role: "engineer", capabilities: "Owns PRs" },
        { name: "Product Partner", role: "pm", title: "Product Partner" },
      ],
    });
  });

  it("shows a parsed recommendation preview once the block closes during stream", () => {
    const complete = [
      "Here is my recommendation.",
      "",
      "%%RECOMMENDATION%%",
      '{"title":"Verify C7","assigneeAgentName":"Repository Engineer"}',
      "%%/RECOMMENDATION%%",
    ].join("\n");

    expect(splitStreamingFacilitatorContent(complete)).toEqual({
      displayBody: "Here is my recommendation.",
      streamingRecommendation: {
        title: "Verify C7",
        assigneeAgentName: "Repository Engineer",
      },
      recommendationLoading: false,
    });
  });

  it("parses knowledge update recommendation fields", () => {
    const raw = [
      "This is worth capturing in the Knowledge Base.",
      "",
      "%%RECOMMENDATION%%",
      '{"kind":"knowledge_update","title":"Capture decision: Path B","description":"Record credential resolver choice","assigneeAgentName":"Wiki Maintainer","wikiPath":"wiki/decisions/path-b.md","entryType":"decision_log","sourceExcerpt":"We chose Path B for hosted."}',
      "%%/RECOMMENDATION%%",
    ].join("\n");
    const { recommendation } = parseRoomRecommendation(raw);
    expect(recommendation).toMatchObject({
      kind: "knowledge_update",
      title: "Capture decision: Path B",
      assigneeAgentName: "Wiki Maintainer",
      wikiPath: "wiki/decisions/path-b.md",
      entryType: "decision_log",
      sourceExcerpt: "We chose Path B for hosted.",
    });
  });

  it("parses organization_change recommendations with required action and projectName", () => {
    const raw = [
      "We should spin up a dedicated project.",
      "",
      "%%RECOMMENDATION%%",
      JSON.stringify({
        kind: "organization_change",
        title: "Create Mobile project",
        action: "create_project",
        projectName: "Conference Room Mobile",
        reason: "Isolate mobile workstreams",
        benefit: "Clearer ownership and shipping cadence",
      }),
      "%%/RECOMMENDATION%%",
    ].join("\n");
    const { cleanedBody, recommendation } = parseRoomRecommendation(raw);
    expect(cleanedBody).toBe("We should spin up a dedicated project.");
    expect(recommendation).toMatchObject({
      kind: "organization_change",
      title: "Create Mobile project",
      action: "create_project",
      projectName: "Conference Room Mobile",
      reason: "Isolate mobile workstreams",
      benefit: "Clearer ownership and shipping cadence",
    });
    expect(isOrganizationChangeRecommendation(recommendation)).toBe(true);
  });

  it("rejects organization_change without create_project action or projectName", () => {
    const missingAction = [
      "%%RECOMMENDATION%%",
      '{"kind":"organization_change","title":"Create Mobile","projectName":"Mobile"}',
      "%%/RECOMMENDATION%%",
    ].join("\n");
    expect(parseRoomRecommendation(missingAction).recommendation).toBeNull();

    const invalidAction = [
      "%%RECOMMENDATION%%",
      '{"kind":"organization_change","title":"Create Mobile","action":"move_tasks","projectName":"Mobile"}',
      "%%/RECOMMENDATION%%",
    ].join("\n");
    expect(parseRoomRecommendation(invalidAction).recommendation).toBeNull();

    const missingProject = [
      "%%RECOMMENDATION%%",
      '{"kind":"organization_change","title":"Create Mobile","action":"create_project"}',
      "%%/RECOMMENDATION%%",
    ].join("\n");
    expect(parseRoomRecommendation(missingProject).recommendation).toBeNull();
  });

  it("parses rename_project organization_change recommendations", () => {
    const raw = [
      "This name no longer fits.",
      "",
      "%%RECOMMENDATION%%",
      JSON.stringify({
        kind: "organization_change",
        title: "Conference Room Mobile",
        action: "rename_project",
        projectName: "Mobile",
        newProjectName: "Conference Room Mobile",
        reason: "Matches team vocabulary",
        benefit: "Clearer routing",
      }),
      "%%/RECOMMENDATION%%",
    ].join("\n");
    const { recommendation } = parseRoomRecommendation(raw);
    expect(recommendation).toMatchObject({
      kind: "organization_change",
      action: "rename_project",
      projectName: "Mobile",
      newProjectName: "Conference Room Mobile",
    });
  });

  it("parses archive_project by projectId", () => {
    const raw = [
      "%%RECOMMENDATION%%",
      JSON.stringify({
        kind: "organization_change",
        title: "Archive Legacy Import",
        action: "archive_project",
        projectId: "proj_legacy",
        reason: "Work moved elsewhere",
      }),
      "%%/RECOMMENDATION%%",
    ].join("\n");
    const { recommendation } = parseRoomRecommendation(raw);
    expect(recommendation).toMatchObject({
      kind: "organization_change",
      action: "archive_project",
      targetProjectId: "proj_legacy",
    });
  });

  it("rejects rename_project without resolvable target or new name", () => {
    expect(
      parseRoomRecommendation(
        [
          "%%RECOMMENDATION%%",
          '{"kind":"organization_change","action":"rename_project","title":"New Name"}',
          "%%/RECOMMENDATION%%",
        ].join("\n"),
      ).recommendation,
    ).toBeNull();

    expect(
      parseRoomRecommendation(
        [
          "%%RECOMMENDATION%%",
          '{"kind":"organization_change","action":"rename_project","title":"New Name","projectName":"Mobile"}',
          "%%/RECOMMENDATION%%",
        ].join("\n"),
      ).recommendation,
    ).toMatchObject({ action: "rename_project", newProjectName: undefined, title: "New Name" });
  });

  it("rejects archive_project without resolvable target", () => {
    expect(
      parseRoomRecommendation(
        [
          "%%RECOMMENDATION%%",
          '{"kind":"organization_change","action":"archive_project","title":"Archive it"}',
          "%%/RECOMMENDATION%%",
        ].join("\n"),
      ).recommendation,
    ).toBeNull();
  });

  it("reads organization_change fields from message metadata round-trip", () => {
    const rec = readRoomRecommendation({
      recommendation: {
        kind: "organization_change",
        title: "Create Mobile project",
        action: "create_project",
        projectName: "Conference Room Mobile",
        reason: "Isolate mobile workstreams",
        benefit: "Clearer ownership",
        projectId: "proj_123",
        status: "pending",
      },
    });
    expect(rec).toMatchObject({
      kind: "organization_change",
      title: "Create Mobile project",
      action: "create_project",
      projectName: "Conference Room Mobile",
      reason: "Isolate mobile workstreams",
      benefit: "Clearer ownership",
      projectId: "proj_123",
      status: "pending",
    });
    expect(isOrganizationChangeRecommendation(rec)).toBe(true);
  });
});
