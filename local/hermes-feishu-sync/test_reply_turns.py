import unittest

from reply_turns import safe_private


class PrivateSessionTests(unittest.TestCase):
    def setUp(self):
        self.info = {
            "source": "cli",
            "launch_request": {"safe_mode": True, "toolsets": []},
            "tool_count": 0,
            "enabled_toolsets": [],
            "tools": {},
            "mcp_servers": [{"name": "paseo", "connected": True, "tools": 40}],
        }

    def test_gateway_mcp_inventory_does_not_block_tool_free_session(self):
        self.assertTrue(safe_private({"info": self.info}))

    def test_session_tools_or_an_unverified_policy_still_block_private_replies(self):
        for overrides in (
            {"tools": {"mcp-paseo": ["mcp_paseo_test"]}},
            {"enabled_toolsets": ["mcp-paseo"]},
            {"tool_count": 1},
            {"launch_request": {"safe_mode": False, "toolsets": []}},
        ):
            with self.subTest(overrides=overrides):
                self.assertFalse(safe_private({"info": {**self.info, **overrides}}))
