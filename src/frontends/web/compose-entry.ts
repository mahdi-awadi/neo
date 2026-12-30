// Ready before the main console bundle. Deep links and pending shares need the app's routing first.
import { mainInput } from "./composer";

if (!location.hash && !new URL(location.href).searchParams.has("share")) mainInput();
