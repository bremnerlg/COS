"""The limits the verbs accept, shared by the router (which never routes what an action would refuse) and the actions."""
from . import conf


def within(value, bounds):
    """value (a string or a number) is a whole number inside bounds."""
    v = str(value)
    return v.isdigit() and bounds[0] <= int(v) <= bounds[1]


def clamp(n, bounds):
    return max(bounds[0], min(bounds[1], n))


def reminder_ok(minutes, message):
    return conf.REMINDER_MINUTES[0] <= minutes <= conf.REMINDER_MINUTES[1] and len(message) <= conf.MAX_TEXT
