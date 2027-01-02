// ============================================================
// KillReward v2.0
// kill_reward.nut
// Left 4 Dead 2 VScript
// ============================================================

::KillReward <- {

    // ========================================================
    // Runtime state
    // ========================================================

   Initialized = false,

   Registered = false,

   InitPending = false,

   InitTimer = null,

   InitStartTime = 0.0,

   InitAttempts = 0,

   InitStatus = "NOT_STARTED",

   RegistrationTime = -1.0,

// ========================================================
// Cleanup timer
// ========================================================

  Timer = null,

  TimerReady = false,

    TrackedItems = [],
    SeenDeaths = {},

    LastCommandTime = -100.0,

    LastError = "None",
    LastSkip = "None",

    TraceWarning = false,

    // Zombie class mapping
    ZombieTypes = {

        [1] = "smoker",
        [2] = "boomer",
        [3] = "hunter",
        [4] = "spitter",
        [5] = "jockey",
        [6] = "charger",
        [8] = "tank"
    },

    // Event and reward statistics
    Stats = {

        round_start = 0,
        round_end = 0,
        player_spawn = 0,
        player_say = 0,
        player_death = 0,
        witch_killed = 0,

        special_kills = 0,

        spawned = 0,
        failed = 0,
        cleaned = 0,
        picked = 0,

        duplicate = 0,
        bot_skipped = 0,
        chance_skipped = 0,
        invalid_killer = 0,
        invalid_victim = 0,

        errors = 0
    },


    // ========================================================
    // Logging
    // ========================================================

    function Log(text)
    {
        printl("[KR] " + text);
    },


    function Debug(text)
    {
        if (::KRConfig.DEBUG)
        {
            printl("[KR][DEBUG] " + text);
        }
    },


    function Error(where, error)
    {
        Stats.errors++;

        LastError = where + ": " + error;

        printl("[KR][ERROR] " + LastError);
    },


    function Skip(text)
    {
        LastSkip = text;

        Debug("SKIP: " + text);
    },


    function Valid(ent)
    {
        return ent != null && ent.IsValid();
    },


    function Reply(player, text)
    {
        local message = "[KR] " + text;

        if (Valid(player))
        {
            ClientPrint(player, 3, message);
        }
        else
        {
            printl(message);
        }
    },


    // ========================================================
    // Initialization
    // ========================================================

    function Init()
{
    if (!("KRConfig" in getroottable()))
    {
        throw "Missing KRConfig.";
    }

    if (Registered)
    {
        Log("Game events already registered.");

        EnsureTimer();

        return;
    }

    if (InitPending && Valid(InitTimer))
    {
        Log("Delayed initialization already pending.");

        return;
    }

    Log(
        "Initializing KillReward v" +
        ::KRConfig.VERSION
    );

    ValidateConfig();

    Initialized = false;

    InitPending = true;

    InitAttempts = 0;

    InitStartTime = Time();

    InitStatus = "WAITING_FOR_GAME";

    Log(
        "Delayed initialization scheduled."
    );

    Log(
        "Minimum delay: " +
        ::KRConfig.INIT_DELAY +
        " seconds."
    );

    StartInitTimer();
},


// ========================================================
// Create independent initialization timer
// ========================================================

function StartInitTimer()
{
    try
    {
        if (Valid(InitTimer))
        {
            InitTimer.Kill();

            InitTimer = null;
        }

        InitTimer = SpawnEntityFromTable(
            "info_target",
            {
                targetname = "kr_init_timer"
            }
        );

        if (!Valid(InitTimer))
        {
            throw "Cannot create initialization timer.";
        }

        InitTimer.ValidateScriptScope();

        local scope =
            InitTimer.GetScriptScope();

        if (scope == null)
        {
            throw "Missing initialization timer scope.";
        }

        scope.KRInitThink <- function()
        {
            try
            {
                return ::KillReward.InitThink();
            }
            catch (error)
            {
                ::KillReward.Error(
                    "KRInitThink",
                    error
                );

                ::KillReward.InitPending = false;

                ::KillReward.InitStatus =
                    "THINK_ERROR";

                ::KillReward.StopInitTimer();

                return -1.0;
            }
        };

        AddThinkToEnt(
            InitTimer,
            "KRInitThink"
        );

        Log(
            "Initialization timer created."
        );
    }
    catch (error)
    {
        InitPending = false;

        InitStatus = "TIMER_ERROR";

        Error(
            "StartInitTimer",
            error
        );

        StopInitTimer();
    }
},


// ========================================================
// Stop initialization timer
// ========================================================

function StopInitTimer()
{
    local ent = InitTimer;

    InitTimer = null;

    if (Valid(ent))
    {
        try
        {
            ent.Kill();
        }
        catch (error)
        {
            Error(
                "StopInitTimer",
                error
            );
        }
    }
},


// ========================================================
// Initialization Think
// ========================================================

function InitThink()
{
    local c = ::KRConfig;

    // Prevent duplicate registration

    if (Registered)
    {
        InitPending = false;

        StopInitTimer();

        return -1.0;
    }

    if (!InitPending)
    {
        StopInitTimer();

        return -1.0;
    }

    local elapsed =
        Time() - InitStartTime;

    // Wait for minimum delay

    if (elapsed < c.INIT_DELAY)
    {
        return 0.5;
    }

    // Retry limit

    if (InitAttempts >= c.INIT_MAX_RETRIES)
    {
        InitPending = false;

        InitStatus = "TIMEOUT";

        Error(
            "InitThink",
            "Initialization timed out."
        );

        StopInitTimer();

        return -1.0;
    }

    InitAttempts++;

    local host = null;

    // Check listen server host

    try
    {
        host = GetListenServerHost();
    }
    catch (error)
    {
        InitStatus = "WAITING_FOR_HOST";

        Debug(
            "Host not available yet."
        );

        return c.INIT_RETRY_INTERVAL;
    }

    if (!Valid(host))
    {
        InitStatus = "WAITING_FOR_HOST";

        Debug(
            "Waiting for host. Attempt: " +
            InitAttempts
        );

        return c.INIT_RETRY_INTERVAL;
    }

    // Wait for host to join survivor team

    local team = 0;

    try
    {
        team = NetProps.GetPropInt(
            host,
            "m_iTeamNum"
        );
    }
    catch (error)
    {
        InitStatus = "WAITING_FOR_PLAYER";

        return c.INIT_RETRY_INTERVAL;
    }

    if (team != 2)
    {
        InitStatus = "WAITING_FOR_SURVIVOR";

        Debug(
            "Waiting for survivor team. Team: " +
            team
        );

        return c.INIT_RETRY_INTERVAL;
    }

    // Host is ready

    Log("Listen server host is ready.");

    Log(
        "Initialization delay elapsed: " +
        elapsed +
        " seconds."
    );

    // Register events

    if (!RegisterEvents())
    {
        // If collection itself throws, partial registration
        // cannot be ruled out. Do not blindly recollect.

        InitPending = false;

        StopInitTimer();

        return -1.0;
    }

    // Registration completed

    InitPending = false;

    Initialized = true;

    InitStatus = "READY";

    // Start cleanup timer

    EnsureTimer();

    // Stop initialization timer

    StopInitTimer();

    Log("========================================");
    Log("KillReward is ready.");
    Log("Delayed event registration completed.");
    Log("Waiting for actual game events.");
    Log("========================================");

    // Notify host

    if (c.INIT_NOTIFY)
    {
        try
        {
            ClientPrint(
                host,
                3,
                "[KR] KillReward v" +
                c.VERSION +
                " loaded. Type !kr help"
            );
        }
        catch (error)
        {
            Error(
                "InitNotify",
                error
            );
        }
    }

    return -1.0;
},


// ========================================================
// Register game events
// ========================================================

function RegisterEvents()
{
    if (Registered)
    {
        Debug(
            "Duplicate registration prevented."
        );

        return true;
    }

    try
    {
        InitStatus = "REGISTERING_EVENTS";

        if (!(
            "__CollectGameEventCallbacks"
            in getroottable()
        ))
        {
            throw "Game event collector unavailable.";
        }

        Log(
            "Registering game events..."
        );

        // This is the same function that worked
        // during your manual console test.

        ::__CollectGameEventCallbacks(
            ::KillReward
        );

        Registered = true;

        RegistrationTime = Time();

        Log(
            "Game event registration completed."
        );

        Log(
            "Registration time: " +
            RegistrationTime
        );

        return true;
    }
    catch (error)
    {
        InitStatus = "REGISTRATION_ERROR";

        Error(
            "RegisterEvents",
            error
        );

        return false;
    }
},


    function ValidateConfig()
    {
        local c = ::KRConfig;

        if (c.DROP_MODE != "random" &&
            c.DROP_MODE != "weighted")
        {
            throw "Invalid DROP_MODE.";
        }

        if (c.DROP_POSITION != "smart" &&
            c.DROP_POSITION != "killer" &&
            c.DROP_POSITION != "victim")
        {
            throw "Invalid DROP_POSITION.";
        }

        if (c.NOTIFY_MODE != "off" &&
            c.NOTIFY_MODE != "killer" &&
            c.NOTIFY_MODE != "all")
        {
            throw "Invalid NOTIFY_MODE.";
        }

        if (c.MAX_WORLD_ITEMS < 0 ||
            c.ITEM_LIFETIME < 0 ||
            c.CLEANUP_INTERVAL <= 0)
        {
            throw "Invalid cleanup settings.";
        }

        foreach (key, spec in c.SPECIALS)
        {
            if (spec.chance < 0 ||
                spec.chance > 100)
            {
                throw "Invalid chance: " + key;
            }

            if (!(spec.pool in c.POOLS))
            {
                throw "Missing pool: " + spec.pool;
            }
        }

        foreach (poolName, pool in c.POOLS)
        {
            local total = 0;

            foreach (entry in pool)
            {
                if (!(entry.item in c.ITEMS))
                {
                    throw "Unknown item: " +
                        entry.item;
                }

                if (typeof entry.weight != "integer" ||
                    entry.weight < 0)
                {
                    throw "Invalid weight: " +
                        entry.item;
                }

                total += entry.weight;
            }

            if (total <= 0)
            {
                throw "Empty reward pool: " +
                    poolName;
            }
        }

        Log("Configuration validated.");
    },


    // ========================================================
    // Cleanup timer
    // ========================================================

    function EnsureTimer()
    {
        if (Valid(Timer) && TimerReady)
        {
            return true;
        }

        TimerReady = false;

        try
        {
            if (!Valid(Timer))
            {
                Timer = SpawnEntityFromTable(
                    "info_target",
                    {
                        targetname =
                            "kr_cleanup_timer"
                    }
                );
            }

            if (!Valid(Timer))
            {
                throw "Cannot create cleanup timer.";
            }

            Timer.ValidateScriptScope();

            local scope = Timer.GetScriptScope();

            if (scope == null)
            {
                throw "Missing timer script scope.";
            }

            scope.KRCleanupThink <- function()
            {
                try
                {
                    ::KillReward.Maintenance();
                }
                catch (error)
                {
                    ::KillReward.Error(
                        "CleanupThink",
                        error
                    );
                }

                return ::KRConfig.CLEANUP_INTERVAL;
            };

            AddThinkToEnt(
                Timer,
                "KRCleanupThink"
            );

            TimerReady = true;

            Debug("Cleanup timer created.");

            return true;
        }
        catch (error)
        {
            Error("EnsureTimer", error);

            return false;
        }
    },


    function Maintenance()
    {
        Cleanup(false);

        PruneDeaths();
    },


    // ========================================================
    // Duplicate protection
    // ========================================================

    function PruneDeaths()
    {
        local now = Time();

        local expired = [];

        foreach (key, stamp in SeenDeaths)
        {
            if (now < stamp ||
                now - stamp >
                ::KRConfig.DUPLICATE_WINDOW)
            {
                expired.append(key);
            }
        }

        foreach (key in expired)
        {
            delete SeenDeaths[key];
        }
    },


    function IsDuplicate(key)
    {
        local now = Time();

        PruneDeaths();

        if (key in SeenDeaths)
        {
            Stats.duplicate++;

            Skip("Duplicate death: " + key);

            return true;
        }

        SeenDeaths[key] <- now;

        return false;
    },


    // ========================================================
    // Reward selection
    // ========================================================

    function SelectItem(poolName)
    {
        local c = ::KRConfig;

        if (!(poolName in c.POOLS))
        {
            throw "Unknown pool: " + poolName;
        }

        local pool = c.POOLS[poolName];

        local available = [];

        local total = 0;

        foreach (entry in pool)
        {
            if (entry.weight <= 0)
            {
                continue;
            }

            available.append(entry);

            total += entry.weight;
        }

        if (available.len() == 0)
        {
            throw "No available rewards.";
        }

        // Equal probability
        if (c.DROP_MODE == "random")
        {
            local index = RandomInt(
                0,
                available.len() - 1
            );

            return available[index].item;
        }

        // Weighted probability
        local roll = RandomInt(1, total);

        foreach (entry in available)
        {
            roll -= entry.weight;

            if (roll <= 0)
            {
                return entry.item;
            }
        }

        return available[0].item;
    },


    // ========================================================
    // Smart position
    // ========================================================

    function GroundPosition(position, ignoreEnt)
    {
        if (position == null)
        {
            return null;
        }

        try
        {
            local tr = {

                start = position +
                    Vector(0, 0, 32),

                end = position -
                    Vector(
                        0,
                        0,
                        ::KRConfig.GROUND_DEPTH
                    ),

                mask = 0x200400B
            };

            if (Valid(ignoreEnt))
            {
                tr.ignore <- ignoreEnt;
            }

            TraceLine(tr);

            if (!("hit" in tr) || !tr.hit)
            {
                return null;
            }

            if ("startsolid" in tr &&
                tr.startsolid)
            {
                return null;
            }

            if (!("pos" in tr))
            {
                return null;
            }

            if ("plane_normal" in tr &&
                tr.plane_normal.z < 0.65)
            {
                return null;
            }

            return tr.pos +
                Vector(
                    0,
                    0,
                    ::KRConfig.DROP_HEIGHT
                );
        }
        catch (error)
        {
            if (!TraceWarning)
            {
                TraceWarning = true;

                Error("GroundPosition", error);
            }

            return null;
        }
    },


    function FindPosition(
        killer,
        victimPosition,
        victim
    )
    {
        if (!Valid(killer))
        {
            return null;
        }

        local c = ::KRConfig;

        local killerPosition = killer.GetOrigin();

        local position = null;

        local useVictim =
            victimPosition != null &&
            c.DROP_POSITION != "killer";

        if (useVictim &&
            c.DROP_POSITION == "smart")
        {
            local distance =
                (victimPosition -
                    killerPosition).Length();

            if (distance > c.MAX_DROP_DISTANCE)
            {
                useVictim = false;

                Debug("Victim too far away.");
            }
        }

        if (useVictim)
        {
            local candidate =
                victimPosition +
                Vector(
                    RandomFloat(
                        -c.DROP_RADIUS,
                        c.DROP_RADIUS
                    ),
                    RandomFloat(
                        -c.DROP_RADIUS,
                        c.DROP_RADIUS
                    ),
                    0
                );

            position = GroundPosition(
                candidate,
                victim
            );

            if (position != null)
            {
                return position;
            }

            Debug("Victim ground check failed.");
        }

        // Fallback near killer
        local offsets = [

            Vector(20, 0, 0),
            Vector(-20, 0, 0),
            Vector(0, 20, 0),
            Vector(0, -20, 0),
            Vector(0, 0, 0)
        ];

        foreach (offset in offsets)
        {
            position = GroundPosition(
                killerPosition + offset,
                killer
            );

            if (position != null)
            {
                return position;
            }
        }

        // Last fallback
        Debug("Using killer origin fallback.");

        return killerPosition +
            Vector(0, 0, c.DROP_HEIGHT);
    },


    // ========================================================
    // Item ownership and cleanup
    // ========================================================

    function OwnerState(item)
    {
        // 1  = picked/owned
        // 0  = unowned
        // -1 = cannot verify; never delete

        if (!Valid(item))
        {
            return -1;
        }

        local checked = false;

        local props = [
            "m_hOwner",
            "m_hOwnerEntity"
        ];

        foreach (prop in props)
        {
            try
            {
                if (!NetProps.HasProp(
                    item,
                    prop
                ))
                {
                    continue;
                }

                local owner =
                    NetProps.GetPropEntity(
                        item,
                        prop
                    );

                checked = true;

                if (Valid(owner))
                {
                    return 1;
                }
            }
            catch (error)
            {
                // Try the next property.
            }
        }

        return checked ? 0 : -1;
    },


    function RemoveTracked(index)
    {
        local record = TrackedItems[index];

        local ent = record.ent;

        if (!Valid(ent))
        {
            TrackedItems.remove(index);

            return false;
        }

        // Re-check immediately before deletion.
        local state = OwnerState(ent);

        if (state == 1)
        {
            Stats.picked++;

            TrackedItems.remove(index);

            return false;
        }

        if (state != 0)
        {
            return false;
        }

        try
        {
            ent.Kill();

            TrackedItems.remove(index);

            Stats.cleaned++;

            return true;
        }
        catch (error)
        {
            Error("RemoveTracked", error);

            return false;
        }
    },


    function Cleanup(force)
    {
        local c = ::KRConfig;

        local now = Time();

        local removed = 0;

        for (
            local i = TrackedItems.len() - 1;
            i >= 0;
            i--
        )
        {
            local record = TrackedItems[i];

            local ent = record.ent;

            if (!Valid(ent))
            {
                TrackedItems.remove(i);

                continue;
            }

            local state = OwnerState(ent);

            if (state == 1)
            {
                Stats.picked++;

                TrackedItems.remove(i);

                continue;
            }

            // Unknown ownership:
            // fail safely instead of deleting.
            if (state != 0)
            {
                continue;
            }

            local expired =
                c.AUTO_CLEANUP &&
                c.ITEM_LIFETIME > 0 &&
                now - record.created >=
                c.ITEM_LIFETIME;

            if (force || expired)
            {
                if (RemoveTracked(i))
                {
                    removed++;
                }
            }
        }

        // Maximum number of tracked ground items
        if (!force &&
            c.AUTO_CLEANUP &&
            c.MAX_WORLD_ITEMS > 0)
        {
            local index = 0;

            while (
                TrackedItems.len() >
                    c.MAX_WORLD_ITEMS &&
                index < TrackedItems.len()
            )
            {
                local oldLength =
                    TrackedItems.len();

                if (RemoveTracked(index))
                {
                    removed++;
                }

                if (TrackedItems.len() ==
                    oldLength)
                {
                    index++;
                }
            }
        }

        if (removed > 0)
        {
            Debug(
                "Cleaned items: " + removed
            );
        }

        return removed;
    },


    // ========================================================
    // Spawn reward
    // ========================================================

    function DropReward(position, classname)
    {
        if (position == null)
        {
            Stats.failed++;

            Skip("Missing spawn position.");

            return null;
        }

        try
        {
            local item =
                SpawnEntityFromTable(
                    classname,
                    {
                        origin = position
                    }
                );

            if (!Valid(item))
            {
                Stats.failed++;

                Error(
                    "DropReward",
                    "Invalid spawned entity: " +
                    classname
                );

                return null;
            }

            TrackedItems.append({

                ent = item,

                created = Time(),

                classname = classname
            });

            Stats.spawned++;

            Debug("Spawned: " + classname);

            Cleanup(false);

            if (!TimerReady || !Valid(Timer))
            {
                EnsureTimer();
            }

            return item;
        }
        catch (error)
        {
            Stats.failed++;

            Error("DropReward", error);

            return null;
        }
    },


    // ========================================================
    // Notification
    // ========================================================

    function Notify(killer, special, itemKey)
    {
        local c = ::KRConfig;

        if (c.NOTIFY_MODE == "off")
        {
            return;
        }

        if (!Valid(killer))
        {
            return;
        }

        local itemName =
            c.ITEMS[itemKey].name;

        local specialName =
            c.SPECIALS[special].name;

        local message =
            "[击杀奖励] " +
            specialName +
            " 掉落了 " +
            itemName;

        if (c.NOTIFY_MODE == "all")
        {
            ClientPrint(
                null,
                3,
                message
            );
        }
        else
        {
            if (!IsPlayerABot(killer))
            {
                ClientPrint(
                    killer,
                    3,
                    message
                );
            }
        }
    },


    // ========================================================
    // Reward processing
    // ========================================================

    function ProcessReward(
        special,
        killer,
        victim,
        victimPosition,
        deathKey
    )
    {
        local c = ::KRConfig;

        if (!c.ENABLED)
        {
            return;
        }

        if (!(special in c.SPECIALS))
        {
            return;
        }

        local spec = c.SPECIALS[special];

        if (!spec.enabled)
        {
            Skip(special + " disabled.");

            return;
        }

        if (!Valid(killer))
        {
            Stats.invalid_killer++;

            Skip("Invalid killer.");

            return;
        }

        local killerTeam =
            NetProps.GetPropInt(
                killer,
                "m_iTeamNum"
            );

        if (killerTeam != 2)
        {
            Stats.invalid_killer++;

            Skip("Killer is not a survivor.");

            return;
        }

        if (IsDuplicate(deathKey))
        {
            return;
        }

        Stats.special_kills++;

        if (!c.ALLOW_BOT_KILLS &&
            IsPlayerABot(killer))
        {
            Stats.bot_skipped++;

            Skip("BOT kill disabled.");

            return;
        }

        local roll = RandomInt(1, 100);

        Debug(
            "Type=" + special +
            " Roll=" + roll +
            " Chance=" + spec.chance
        );

        if (roll > spec.chance)
        {
            Stats.chance_skipped++;

            Skip("Reward probability failed.");

            return;
        }

        local itemKey =
            SelectItem(spec.pool);

        local itemDef =
            c.ITEMS[itemKey];

        local position =
            FindPosition(
                killer,
                victimPosition,
                victim
            );

        local spawned =
            DropReward(
                position,
                itemDef.classname
            );

        if (Valid(spawned))
        {
            Notify(
                killer,
                special,
                itemKey
            );
        }
    },


    // ========================================================
    // Special infected death
    // ========================================================

    function HandleDeath(params)
    {
        if (!::KRConfig.ENABLED)
        {
            return;
        }

        if (!("userid" in params))
        {
            return;
        }

        // Ignore common infected / non-player deaths
        if (params.userid <= 0)
        {
            return;
        }

        local victim =
            GetPlayerFromUserID(
                params.userid
            );

        if (!Valid(victim))
        {
            Stats.invalid_victim++;

            Skip("Victim no longer available.");

            return;
        }

        local team =
            NetProps.GetPropInt(
                victim,
                "m_iTeamNum"
            );

        if (team != 3)
        {
            return;
        }

        local zombieClass =
            NetProps.GetPropInt(
                victim,
                "m_zombieClass"
            );

        if (!(zombieClass in ZombieTypes))
        {
            return;
        }

        local special =
            ZombieTypes[zombieClass];

        Debug(
            "Special death: " +
            special +
            " userid=" +
            params.userid
        );

        local killer = null;

        if ("attacker" in params &&
            params.attacker > 0)
        {
            killer =
                GetPlayerFromUserID(
                    params.attacker
                );
        }

        local position =
            victim.GetOrigin();

        local deathKey =
            "player:" + params.userid;

        ProcessReward(
            special,
            killer,
            victim,
            position,
            deathKey
        );
    },


    // ========================================================
    // Witch death
    // ========================================================

    function HandleWitch(params)
    {
        if (!::KRConfig.ENABLED)
        {
            return;
        }

        if (!("userid" in params) ||
            params.userid <= 0)
        {
            Stats.invalid_killer++;

            Skip("Witch killer missing.");

            return;
        }

        local killer =
            GetPlayerFromUserID(
                params.userid
            );

        local witch = null;

        local position = null;

        local witchID = 0;

        if ("witchid" in params)
        {
            witchID = params.witchid;
        }

        if (witchID > 0)
        {
            try
            {
                witch =
                    EntIndexToHScript(
                        witchID
                    );

                if (Valid(witch))
                {
                    position =
                        witch.GetOrigin();
                }
            }
            catch (error)
            {
                Debug(
                    "Witch entity unavailable."
                );
            }
        }

        local deathKey =
            "witch:" + witchID;

        if (witchID <= 0)
        {
            deathKey =
                "witch:unknown:" +
                params.userid;
        }

        ProcessReward(
            "witch",
            killer,
            witch,
            position,
            deathKey
        );
    },


    // ========================================================
    // Diagnostics
    // ========================================================

    function Flag(value)
    {
        return value ? "ON" : "OFF";
    },


    function Status(player)
    {
        local c = ::KRConfig;

        Reply(
            player,
            "KillReward v" + c.VERSION
        );

        Reply(
            player,
            "奖励=" + Flag(c.ENABLED) +
            " BOT=" + Flag(c.ALLOW_BOT_KILLS) +
            " DEBUG=" + Flag(c.DEBUG)
        );

        Reply(
            player,
            "模式=" + c.DROP_MODE +
            " 位置=" + c.DROP_POSITION
        );

        Reply(
            player,
            "提示=" + c.NOTIFY_MODE +
            " 清理=" + Flag(c.AUTO_CLEANUP)
        );

        Reply(
            player,
            "生成=" + Stats.spawned +
            " 跟踪=" + TrackedItems.len() +
            " 失败=" + Stats.failed
        );
    },


    function ShowEvents(player)
    {
        local s = Stats;

        Reply(
            player,
            "round_start=" + s.round_start +
            " round_end=" + s.round_end
        );

        Reply(
            player,
            "player_spawn=" + s.player_spawn +
            " player_say=" + s.player_say
        );

        Reply(
            player,
            "player_death=" + s.player_death +
            " witch_killed=" + s.witch_killed
        );
    },


    function ShowStats(player)
    {
        local s = Stats;

        Reply(
            player,
            "特感击杀=" + s.special_kills +
            " 生成=" + s.spawned +
            " 失败=" + s.failed
        );

        Reply(
            player,
            "BOT跳过=" + s.bot_skipped +
            " 概率跳过=" + s.chance_skipped
        );

        Reply(
            player,
            "重复拦截=" + s.duplicate +
            " 自动/手动清理=" + s.cleaned
        );

        Reply(
            player,
            "已拾取=" + s.picked +
            " 错误=" + s.errors
        );

        Reply(
            player,
            "无效击杀者=" + s.invalid_killer +
            " 无效死者=" + s.invalid_victim
        );
    },

    
function Check(player)
{
    Reply(
        player,
        "===== KillReward Diagnostics ====="
    );

    Reply(
        player,
        "Version: " +
        ::KRConfig.VERSION
    );

    Reply(
        player,
        "Init status: " +
        InitStatus
    );

    Reply(
        player,
        "Initialized: " +
        Flag(Initialized)
    );

    Reply(
        player,
        "Init pending: " +
        Flag(InitPending)
    );

    Reply(
        player,
        "Init timer: " +
        Flag(Valid(InitTimer))
    );

    Reply(
        player,
        "Init attempts: " +
        InitAttempts
    );

    Reply(
        player,
        "Events registered: " +
        Flag(Registered)
    );

    Reply(
        player,
        "Registration time: " +
        RegistrationTime
    );

    Reply(
        player,
        "Cleanup timer: " +
        Flag(
            TimerReady &&
            Valid(Timer)
        )
    );

    ShowEvents(player);

    local received =
        Stats.player_say +
        Stats.player_death +
        Stats.player_spawn +
        Stats.witch_killed +
        Stats.round_start +
        Stats.round_end;

    Reply(
        player,
        "Received events: " +
        received
    );

    if (received > 0)
    {
        Reply(
            player,
            "Event callback execution: OK"
        );
    }
    else
    {
        Reply(
            player,
            "Event callback execution: WAITING"
        );
    }

    Reply(
        player,
        "Tracked items: " +
        TrackedItems.len()
    );

    Reply(
        player,
        "Last skip: " +
        LastSkip
    );

    Reply(
        player,
        "Last error: " +
        LastError
    );

    Reply(
        player,
        "================================"
    );
},


    function ShowConfig(player)
    {
        foreach (
            key,
            spec in ::KRConfig.SPECIALS
        )
        {
            Reply(
                player,
                key + " " +
                Flag(spec.enabled) +
                " " + spec.chance + "% " +
                spec.pool
            );
        }
    },


    function Help(player)
    {
        Reply(
            player,
            "!kr status | check | events | stats"
        );

        Reply(
            player,
            "!kr on | off | config | errors"
        );

        Reply(
            player,
            "!kr bot on/off | debug on/off"
        );

        Reply(
            player,
            "!kr mode random/weighted"
        );

        Reply(
            player,
            "!kr pos smart/killer/victim"
        );

        Reply(
            player,
            "!kr chance hunter 80"
        );

        Reply(
            player,
            "!kr special hunter on/off"
        );

        Reply(
            player,
            "!kr notify off/killer/all"
        );

        Reply(
            player,
            "!kr test pills | test hunter"
        );

        Reply(
            player,
            "!kr items | clear"
        );
    },


    // ========================================================
    // Command helpers
    // ========================================================

    function ParseChance(text)
    {
        if (text.len() == 0 ||
            text.len() > 3)
        {
            return null;
        }

        foreach (ch in text)
        {
            if (ch < 48 || ch > 57)
            {
                return null;
            }
        }

        local value =
            text.tointeger();

        if (value < 0 || value > 100)
        {
            return null;
        }

        return value;
    },


    function TestReward(player, key)
    {
        local c = ::KRConfig;

        local target = player;

        if (!Valid(target))
        {
            target =
                GetListenServerHost();
        }

        if (!Valid(target))
        {
            Reply(
                player,
                "无法获取本地主机。"
            );

            return;
        }

        if (key == "adren")
        {
            key = "adrenaline";
        }

        if (key == "bile")
        {
            key = "vomit";
        }

        local itemKey = null;

        if (key in c.ITEMS)
        {
            itemKey = key;
        }
        else if (key in c.SPECIALS)
        {
            itemKey =
                SelectItem(
                    c.SPECIALS[key].pool
                );
        }
        else if (key == "random")
        {
            itemKey =
                SelectItem("ALL");
        }
        else
        {
            Reply(
                player,
                "未知物品或特感: " + key
            );

            return;
        }

        local position =
            FindPosition(
                target,
                null,
                null
            );

        local ent =
            DropReward(
                position,
                c.ITEMS[itemKey].classname
            );

        if (Valid(ent))
        {
            Reply(
                player,
                "测试生成成功: " +
                c.ITEMS[itemKey].name
            );
        }
        else
        {
            Reply(
                player,
                "生成失败，请检查 errors。"
            );
        }
    },


    // ========================================================
    // Shared command processor
    // ========================================================

    function Command(line, player = null)
    {
        if (typeof line != "string")
        {
            return;
        }

        local c = ::KRConfig;

        local args =
            split(
                strip(line).tolower(),
                " \t\r\n"
            );

        if (args.len() == 0)
        {
            Help(player);

            return;
        }

        local cmd = args[0];

        local count = args.len();


        // ----------------------------------------------------
        // Read-only commands
        // ----------------------------------------------------

        if (cmd == "help")
        {
            Help(player);

            return;
        }

        if (cmd == "status")
        {
            Status(player);

            return;
        }

        if (cmd == "check")
        {
            Check(player);

            return;
        }

        if (cmd == "events")
        {
            ShowEvents(player);

            return;
        }

        if (cmd == "stats")
        {
            ShowStats(player);

            return;
        }

        if (cmd == "config")
        {
            ShowConfig(player);

            return;
        }

        if (cmd == "errors")
        {
            Reply(
                player,
                "错误次数: " + Stats.errors
            );

            Reply(
                player,
                "最后错误: " + LastError
            );

            Reply(
                player,
                "最后跳过: " + LastSkip
            );

            return;
        }

        if (cmd == "version")
        {
            Reply(
                player,
                "KillReward v" + c.VERSION
            );

            return;
        }

        if (cmd == "items")
        {
            Cleanup(false);

            Reply(
                player,
                "当前跟踪物品: " +
                TrackedItems.len()
            );

            return;
        }


        // ----------------------------------------------------
        // Enable / disable
        // ----------------------------------------------------

        if (cmd == "on" || cmd == "off")
        {
            c.ENABLED = cmd == "on";

            Reply(
                player,
                "奖励系统: " + Flag(c.ENABLED)
            );

            return;
        }


        // ----------------------------------------------------
        // Boolean settings
        // ----------------------------------------------------

        if (cmd == "bot" ||
            cmd == "debug" ||
            cmd == "cleanup")
        {
            if (count != 2 ||
                (args[1] != "on" &&
                 args[1] != "off"))
            {
                Reply(
                    player,
                    "用法: " + cmd + " on/off"
                );

                return;
            }

            local value =
                args[1] == "on";

            if (cmd == "bot")
            {
                c.ALLOW_BOT_KILLS = value;
            }
            else if (cmd == "debug")
            {
                c.DEBUG = value;
            }
            else
            {
                c.AUTO_CLEANUP = value;

                if (value)
                {
                    EnsureTimer();
                }
            }

            Reply(
                player,
                cmd + " = " + Flag(value)
            );

            return;
        }


        // ----------------------------------------------------
        // Reward mode
        // ----------------------------------------------------

        if (cmd == "mode")
        {
            if (count != 2 ||
                (args[1] != "random" &&
                 args[1] != "weighted"))
            {
                Reply(
                    player,
                    "用法: mode random/weighted"
                );

                return;
            }

            c.DROP_MODE = args[1];

            Reply(
                player,
                "奖励模式: " + c.DROP_MODE
            );

            return;
        }


        // ----------------------------------------------------
        // Position
        // ----------------------------------------------------

        if (cmd == "pos")
        {
            if (count != 2 ||
                (args[1] != "smart" &&
                 args[1] != "killer" &&
                 args[1] != "victim"))
            {
                Reply(
                    player,
                    "用法: pos smart/killer/victim"
                );

                return;
            }

            c.DROP_POSITION = args[1];

            Reply(
                player,
                "掉落位置: " +
                c.DROP_POSITION
            );

            return;
        }


        // ----------------------------------------------------
        // Notifications
        // ----------------------------------------------------

        if (cmd == "notify")
        {
            if (count != 2 ||
                (args[1] != "off" &&
                 args[1] != "killer" &&
                 args[1] != "all"))
            {
                Reply(
                    player,
                    "用法: notify off/killer/all"
                );

                return;
            }

            c.NOTIFY_MODE = args[1];

            Reply(
                player,
                "奖励提示: " +
                c.NOTIFY_MODE
            );

            return;
        }


        // ----------------------------------------------------
        // Independent probability
        // ----------------------------------------------------

        if (cmd == "chance")
        {
            if (count != 3)
            {
                Reply(
                    player,
                    "用法: chance hunter 80"
                );

                return;
            }

            local special = args[1];

            if (!(special in c.SPECIALS) &&
                special != "all")
            {
                Reply(
                    player,
                    "未知特感: " + special
                );

                return;
            }

            local value =
                ParseChance(args[2]);

            if (value == null)
            {
                Reply(
                    player,
                    "概率必须为0至100的整数。"
                );

                return;
            }

            if (special == "all")
            {
                foreach (
                    key,
                    spec in c.SPECIALS
                )
                {
                    spec.chance = value;
                }
            }
            else
            {
                c.SPECIALS[special].chance =
                    value;
            }

            Reply(
                player,
                special + " 掉落概率: " +
                value + "%"
            );

            return;
        }


        // ----------------------------------------------------
        // Independent special switch
        // ----------------------------------------------------

        if (cmd == "special")
        {
            if (count != 3)
            {
                Reply(
                    player,
                    "用法: special hunter on/off"
                );

                return;
            }

            local special = args[1];

            if (!(special in c.SPECIALS))
            {
                Reply(
                    player,
                    "未知特感: " + special
                );

                return;
            }

            if (args[2] != "on" &&
                args[2] != "off")
            {
                Reply(
                    player,
                    "参数必须为on或off。"
                );

                return;
            }

            c.SPECIALS[special].enabled =
                args[2] == "on";

            Reply(
                player,
                special + " = " +
                Flag(
                    c.SPECIALS[special].enabled
                )
            );

            return;
        }


        // ----------------------------------------------------
        // Manual test
        // ----------------------------------------------------

        if (cmd == "test")
        {
            if (count != 2)
            {
                Reply(
                    player,
                    "用法: test pills"
                );

                return;
            }

            TestReward(
                player,
                args[1]
            );

            return;
        }


        // ----------------------------------------------------
        // Manual cleanup
        // ----------------------------------------------------

        if (cmd == "clear")
        {
            local removed =
                Cleanup(true);

            Reply(
                player,
                "已清理奖励: " + removed
            );

            return;
        }


        Reply(
            player,
            "未知命令，请输入 !kr help"
        );
    },


    // ========================================================
    // Chat management
    // ========================================================

    function HandleChat(params)
    {
        local c = ::KRConfig;

        if (!c.CHAT_COMMANDS)
        {
            return;
        }

        if (!("userid" in params) ||
            !("text" in params))
        {
            return;
        }

        local text =
            strip(
                params.text
            ).tolower();

        if (text.len() < 3)
        {
            return;
        }

        local prefix =
            text.slice(0, 3);

        if (prefix != "!kr" &&
            prefix != "/kr")
        {
            return;
        }

        if (text.len() > 3 &&
            text[3] != 32 &&
            text[3] != 9)
        {
            return;
        }

        local player =
            GetPlayerFromUserID(
                params.userid
            );

        if (!Valid(player))
        {
            Skip("Invalid chat player.");

            return;
        }

        // Listen server host only
        local host =
            GetListenServerHost();

        if (!Valid(host) ||
            player != host)
        {
            Debug(
                "Unauthorized chat command."
            );

            return;
        }

        local now = Time();

        if (now >= LastCommandTime &&
            now - LastCommandTime <
            c.COMMAND_COOLDOWN)
        {
            return;
        }

        LastCommandTime = now;

        if (text.len() == 3)
        {
            Help(player);

            return;
        }

        local command =
            strip(
                text.slice(3)
            );

        Debug("Host command: " + command);

        Command(
            command,
            player
        );
    },


    // ========================================================
    // Game event callbacks
    // ========================================================

    function OnGameEvent_player_death(params)
    {
        local kr = ::KillReward;

        kr.Stats.player_death++;

        try
        {
            kr.HandleDeath(params);
        }
        catch (error)
        {
            kr.Error(
                "player_death",
                error
            );
        }
    },


    function OnGameEvent_witch_killed(params)
    {
        local kr = ::KillReward;

        kr.Stats.witch_killed++;

        try
        {
            kr.Debug(
                "witch_killed received."
            );

            kr.HandleWitch(params);
        }
        catch (error)
        {
            kr.Error(
                "witch_killed",
                error
            );
        }
    },


    function OnGameEvent_player_say(params)
    {
        local kr = ::KillReward;

        kr.Stats.player_say++;

        try
        {
            kr.Debug(
                "player_say received."
            );

            kr.HandleChat(params);
        }
        catch (error)
        {
            kr.Error(
                "player_say",
                error
            );
        }
    },


    function OnGameEvent_player_spawn(params)
    {
        local kr = ::KillReward;

        kr.Stats.player_spawn++;

        try
        {
            if ("userid" in params)
            {
                local key =
                    "player:" +
                    params.userid;

                if (key in kr.SeenDeaths)
                {
                    delete kr.SeenDeaths[key];
                }
            }

            if (!kr.TimerReady ||
                !kr.Valid(kr.Timer))
            {
                kr.EnsureTimer();
            }
        }
        catch (error)
        {
            kr.Error(
                "player_spawn",
                error
            );
        }
    },


    function OnGameEvent_round_start(params)
    {
        local kr = ::KillReward;

        kr.Stats.round_start++;

        try
        {
            kr.Log(
                "round_start received."
            );

            kr.SeenDeaths.clear();

            kr.LastCommandTime = -100.0;

            kr.Cleanup(false);

            kr.EnsureTimer();
        }
        catch (error)
        {
            kr.Error(
                "round_start",
                error
            );
        }
    },


    function OnGameEvent_round_end(params)
    {
        local kr = ::KillReward;

        kr.Stats.round_end++;

        try
        {
            kr.Log(
                "round_end received."
            );

            kr.SeenDeaths.clear();

            kr.Cleanup(false);
        }
        catch (error)
        {
            kr.Error(
                "round_end",
                error
            );
        }
    }
};


// ============================================================
// Independent console interface
// ============================================================

::KR <- function(command = "status")
{
    try
    {
        ::KillReward.Command(
            command,
            null
        );
    }
    catch (error)
    {
        ::KillReward.Error(
            "ConsoleCommand",
            error
        );
    }
};

::KRInit <- function()
{
    local kr = ::KillReward;

    printl("[KR] ===== Initialization Status =====");

    printl(
        "[KR] Status: " +
        kr.InitStatus
    );

    printl(
        "[KR] Initialized: " +
        kr.Initialized
    );

    printl(
        "[KR] Registered: " +
        kr.Registered
    );

    printl(
        "[KR] Pending: " +
        kr.InitPending
    );

    printl(
        "[KR] Attempts: " +
        kr.InitAttempts
    );

    printl(
        "[KR] Init timer valid: " +
        kr.Valid(kr.InitTimer)
    );

    printl(
        "[KR] Cleanup timer valid: " +
        kr.Valid(kr.Timer)
    );

    printl(
        "[KR] Current time: " +
        Time()
    );

    printl(
        "[KR] Init start: " +
        kr.InitStartTime
    );

    printl(
        "[KR] Registration time: " +
        kr.RegistrationTime
    );

    printl(
        "[KR] Last error: " +
        kr.LastError
    );

    printl("[KR] =================================");
};

printl("[KR] Core definitions loaded.");
