import {request} from "./client";

export const undoCategoryRule = (id: number, applicationId: number) => request<{ok: true; partial: boolean}>(`/api/category-rules/${id}/undo/${applicationId}/`, {method: "POST", invalidateOnFailure: true});
