using Microsoft.AspNetCore.Http;
using NUnit.Framework;
using System.Net;
using TS3AudioBot.Web.Api;

namespace TS3ABotUnitTests
{
	[TestFixture]
	public class WebApiTests
	{
		[TestCase("127.0.0.1", null, null, "127.0.0.1")]
		[TestCase("10.0.0.5", "X-Real-IP", "127.0.0.1", "10.0.0.5")]
		[TestCase("127.0.0.1", "CF-Connecting-IP", "1.2.3.4", "1.2.3.4")]
		[TestCase("127.0.0.1", "CF-Connecting-IP", "junk", "255.255.255.255")]
		[TestCase("127.0.0.1", "X-Real-IP", "1.2.3.4", "1.2.3.4")]
		[TestCase("127.0.0.1", "x-real-ip", "junk", "255.255.255.255")]
		[TestCase("127.0.0.1", "X-Forwarded-For", "1.2.3.4", "255.255.255.255")]
		[TestCase("127.0.0.1", "Forwarded", "for=1.2.3.4", "255.255.255.255")]
		public void ClientAddress_NeverTreatsAProxiedUnknownAsLocal(string remote, string header, string value, string expected)
		{
			var headers = new HeaderDictionary();
			if (header != null)
				headers[header] = value;
			Assert.AreEqual(IPAddress.Parse(expected), WebApi.ClientAddress(IPAddress.Parse(remote), headers));
		}
	}
}
