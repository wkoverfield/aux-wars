import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { getFunctionName } from "convex/server";

const queryResults = {};
const mutations = {};
const showToast = vi.fn();

function mutationFor(name) {
  if (!mutations[name]) mutations[name] = vi.fn(async () => ({ code: "OK" }));
  return mutations[name];
}

vi.mock("convex/react", () => ({
  useQuery: (ref, args) => (args === "skip" ? undefined : queryResults[getFunctionName(ref)]),
  useMutation: (ref) => mutationFor(getFunctionName(ref)),
}));
const createSession = vi.fn();
vi.mock("../../hooks/useSession", () => ({
  useSession: () => ({
    session: { playerId: "p1", connectionId: "c1", playerName: "Wil" },
    clearSession: vi.fn(),
    updateSession: vi.fn(),
    createSession,
  }),
}));
vi.mock("../../hooks/useHeartbeat", () => ({ useHeartbeat: () => {} }));
vi.mock("../../contexts/ToastContext", () => ({ useToast: () => ({ showToast }) }));
vi.mock("../../services/analytics", () => ({
  captureGameEvent: vi.fn(),
  gameProperties: vi.fn(() => ({})),
}));
vi.mock("../../services/RoomProvider", () => ({
  useRoom: () => ({ room: { isPublic: false }, loading: false }),
}));
vi.mock("../../components/ScrollFade", () => ({ default: ({ children }) => <div>{children}</div> }));
vi.mock("../../components/SettingsModal", () => ({ default: () => null }));
vi.mock("../../components/SettingsPreview", () => ({ default: () => null }));
vi.mock("../../components/SessionTakenOverModal", () => ({ default: () => null }));
vi.mock("../quickplay/PublicLobby", () => ({ default: () => null }));

const { default: Lobby } = await import("./Lobby");

const UPDATE = "game/rooms:updatePlayerName";

function setPlayers(me) {
  queryResults["game/rooms:getPlayers"] = [
    { playerId: "p1", name: "Wil", isHost: true, isReady: false, ...me },
    { playerId: "p2", name: "Kay", isHost: false, isReady: true },
  ];
}

function ui() {
  return (
    <MemoryRouter initialEntries={["/lobby/ABC123"]}>
      <Routes>
        <Route path="/lobby/:gameCode" element={<Lobby />} />
      </Routes>
    </MemoryRouter>
  );
}

const readyButton = () => screen.getByRole("button", { name: /Ready/ });

describe("Lobby ready and nickname", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const key of Object.keys(mutations)) delete mutations[key];
    showToast.mockClear();
    queryResults["game/rooms:getRoomByCode"] = { room: { settings: {} } };
    setPlayers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("does not write on mount when the name matches the server", async () => {
    render(ui());
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(mutationFor(UPDATE)).not.toHaveBeenCalled();
  });

  it("sends Ready immediately as an isReady-only write and shows it optimistically", async () => {
    render(ui());
    await act(async () => { fireEvent.click(readyButton()); });
    expect(mutationFor(UPDATE)).toHaveBeenCalledTimes(1);
    expect(mutationFor(UPDATE)).toHaveBeenCalledWith({
      code: "ABC123", playerId: "p1", connectionId: "c1", isReady: true,
    });
    expect(readyButton().textContent).toBe("Ready");
  });

  it("tells a host who readies up alone that a game needs 2 players, once", async () => {
    queryResults["game/rooms:getPlayers"] = [{ playerId: "p1", name: "Wil", isHost: true, isReady: false }];
    render(ui());
    await act(async () => { fireEvent.click(readyButton()); });
    await act(async () => { fireEvent.click(readyButton()); });
    await act(async () => { fireEvent.click(readyButton()); });
    const hints = showToast.mock.calls.filter(([message]) => /at least 2 players/.test(message));
    expect(hints).toHaveLength(1);
  });

  it("says nothing extra on Ready when another player is in the room", async () => {
    render(ui());
    await act(async () => { fireEvent.click(readyButton()); });
    expect(showToast).not.toHaveBeenCalled();
  });

  it("keeps Ready when the player types a name after tapping it", async () => {
    const { rerender } = render(ui());
    await act(async () => { fireEvent.click(readyButton()); });
    // Server confirms the Ready tap.
    setPlayers({ isReady: true });
    rerender(ui());

    fireEvent.change(screen.getByLabelText("Nickname"), { target: { value: "Wilson " } });
    await act(async () => { vi.advanceTimersByTime(300); });

    const calls = mutationFor(UPDATE).mock.calls.map(([args]) => args);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ code: "ABC123", playerId: "p1", connectionId: "c1", name: "Wilson" });
    expect("isReady" in calls[1]).toBe(false);
    expect(readyButton().textContent).toBe("Ready");
  });

  it("keeps the optimistic Ready while the server still shows the old value", async () => {
    const { rerender } = render(ui());
    await act(async () => { fireEvent.click(readyButton()); });
    rerender(ui()); // server row still isReady: false
    expect(readyButton().textContent).toBe("Ready");
  });

  it("shows the server Ready state after a reload", () => {
    setPlayers({ isReady: true });
    render(ui());
    expect(readyButton().textContent).toBe("Ready");
  });

  it("reverts the Ready tap when the server refuses it", async () => {
    mutationFor(UPDATE).mockResolvedValueOnce({ code: "CONNECTION_TAKEN_OVER" });
    render(ui());
    await act(async () => { fireEvent.click(readyButton()); });
    expect(readyButton().textContent).toBe("Not Ready");
  });

  it("debounces name saves and saves at once on blur without resending", async () => {
    render(ui());
    const input = screen.getByLabelText("Nickname");
    fireEvent.change(input, { target: { value: "Wi" } });
    fireEvent.change(input, { target: { value: "Wilso" } });
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(mutationFor(UPDATE)).not.toHaveBeenCalled();

    await act(async () => { fireEvent.blur(input); });
    expect(mutationFor(UPDATE)).toHaveBeenCalledTimes(1);
    expect(mutationFor(UPDATE).mock.calls[0][0].name).toBe("Wilso");

    await act(async () => { vi.advanceTimersByTime(1000); fireEvent.blur(input); });
    expect(mutationFor(UPDATE)).toHaveBeenCalledTimes(1);
  });

  it("saves on Enter and skips a name equal to the server name", async () => {
    render(ui());
    const input = screen.getByLabelText("Nickname");
    fireEvent.change(input, { target: { value: " Wil " } });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(mutationFor(UPDATE)).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "Kay2" } });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(mutationFor(UPDATE)).toHaveBeenCalledTimes(1);
  });
});

describe("Lobby Quick Play line for a host who is alone", () => {
  const JOIN = "quickPlay:join";
  const LEAVE = "game/rooms:leaveGame";
  const line = () => screen.queryByRole("button", { name: /Quick Play/ });

  beforeEach(() => {
    for (const key of Object.keys(mutations)) delete mutations[key];
    showToast.mockClear();
    createSession.mockClear();
    queryResults["game/rooms:getRoomByCode"] = { room: { settings: {} } };
    queryResults["game/rooms:getPlayers"] = [{ playerId: "p1", name: "Wil", isHost: true, isReady: false }];
    queryResults["quickPlay:waitingCount"] = { waiting: 2 };
  });

  afterEach(() => {
    cleanup();
    delete queryResults["quickPlay:waitingCount"];
  });

  it("shows when people are waiting in Quick Play", () => {
    render(ui());
    expect(line().textContent).toBe("Nobody to play with? Join 2 waiting in Quick Play");
  });

  it("is hidden when nobody is waiting", () => {
    queryResults["quickPlay:waitingCount"] = { waiting: 0 };
    render(ui());
    expect(line()).toBeNull();
  });

  it("is hidden once a second player is in the room, and from non-hosts", () => {
    setPlayers();
    const { unmount } = render(ui());
    expect(line()).toBeNull();
    unmount();
    queryResults["game/rooms:getPlayers"] = [{ playerId: "p1", name: "Wil", isHost: false, isReady: false }];
    render(ui());
    expect(line()).toBeNull();
  });

  it("takes a Quick Play seat, then leaves the private room", async () => {
    mutations[JOIN] = vi.fn(async () => ({ success: true, code: "QP1234", name: "Loud Otter" }));
    render(ui());
    await act(async () => { fireEvent.click(line()); });
    expect(mutations[JOIN]).toHaveBeenCalledTimes(1);
    expect(mutations[JOIN].mock.calls[0][0]).toMatchObject({ connectionId: "c1" });
    expect(mutations[LEAVE]).toHaveBeenCalledWith({ code: "ABC123", playerId: "p1", connectionId: "c1" });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ gameCode: "QP1234", playerName: "Loud Otter", lastPhase: "lobby" })
    );
  });

  it("stays in the private room when Quick Play refuses the seat", async () => {
    mutations[JOIN] = vi.fn(async () => ({ success: false, message: "Slow down" }));
    render(ui());
    await act(async () => { fireEvent.click(line()); });
    expect(mutations[LEAVE]).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith("Slow down", "error");
    expect(line().disabled).toBe(false);
  });
});

describe("Lobby Local Play card", () => {
  beforeEach(() => {
    for (const key of Object.keys(mutations)) delete mutations[key];
  });
  afterEach(cleanup);

  it("shows the host the screen address when Local Play is on", () => {
    queryResults["game/rooms:getRoomByCode"] = { room: { settings: { localPlay: true } } };
    setPlayers();
    render(ui());
    expect(screen.getByText("Local Play")).toBeTruthy();
    expect(screen.getByText("/screen/ABC123")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
  });

  it("hides the card from players who are not the host, and when Local Play is off", () => {
    queryResults["game/rooms:getRoomByCode"] = { room: { settings: { localPlay: true } } };
    setPlayers({ isHost: false });
    render(ui());
    expect(screen.queryByText("Local Play")).toBeNull();
    cleanup();
    queryResults["game/rooms:getRoomByCode"] = { room: { settings: {} } };
    setPlayers();
    render(ui());
    expect(screen.queryByText("Local Play")).toBeNull();
  });

  it("one Invite button opens the invite sheet", () => {
    queryResults["game/rooms:getRoomByCode"] = { room: { settings: { localPlay: true } } };
    setPlayers();
    render(ui());
    expect(screen.queryByRole("button", { name: "Show QR code" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Invite friends" }));
    expect(screen.getByRole("dialog", { name: "Invite friends" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy invite link/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Show QR code/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Play on a TV/ })).toBeNull();
  });

  it("shows the host a TV icon while Local Play is off, which turns it on in place", async () => {
    queryResults["game/rooms:getRoomByCode"] = {
      room: { settings: { numberOfRounds: 3, roundLength: 60, snippetDuration: 30, selectedPrompts: ["a"] } },
    };
    setPlayers();
    render(ui());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Play on a TV/ }));
    });
    expect(mutations["game/rooms:updateSettings"]).toHaveBeenCalledWith(
      expect.objectContaining({ code: "ABC123", numberOfRounds: 3, selectedPrompts: ["a"], localPlay: true }),
    );
  });

  it("does not show the TV icon to a player who is not the host", () => {
    queryResults["game/rooms:getRoomByCode"] = { room: { settings: {} } };
    setPlayers({ isHost: false });
    render(ui());
    expect(screen.queryByRole("button", { name: /Play on a TV/ })).toBeNull();
  });
});
