import type { ComponentProps } from "react";
import { ProfileModelPicker as HostModelPicker } from "../client/ProfileModelPicker";
import { abilityOf, type ApiFormat } from "../shared/api-formats";

type ProfileModelPickerProps = Omit<ComponentProps<typeof HostModelPicker>, "ability"> & { apiFormat?: ApiFormat };

/** The host's model picker for a Box, which names the connections it wants by API Format. */
export const ProfileModelPicker = ({ apiFormat = "chat-completions", ...props }: ProfileModelPickerProps) => (
	<HostModelPicker {...props} ability={abilityOf(apiFormat)} />
);
